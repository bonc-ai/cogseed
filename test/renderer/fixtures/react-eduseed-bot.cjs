const { openBotModule } = require('./bot-workbench-nav.cjs');
const { app, BrowserWindow, ipcMain, session } = require('electron');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const root = path.resolve(__dirname, '../../..');
const rendererEntry = path.resolve(process.argv[2]);
const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'cogseed-react-eduseed-bot-'));
process.env.COGSEED_WORKSPACE_ROOT = path.join(temporary, 'data');
process.env.EDUSEED_PLATFORM_BASE_URL = 'https://eduseed-bot-fixture.invalid/edu';
process.env.NODE_ENV = 'test';
app.setPath('userData', path.join(temporary, 'electron'));
require('tsx/cjs');
require('tsx/esm/api').register();

const load = file => require(path.join(root, 'src/main', file));
const uid = 'react-eduseed-fixture';
const packageName = 'eduseed-course-client';
const tables = Object.fromEntries(['zh', 'en'].map(lang => [lang,
  JSON.parse(fs.readFileSync(path.join(root, `src/renderer/locales/${lang}.json`), 'utf8'))]));
const capabilityDirectory = (connected) => ({
  ok: true,
  connected,
  account: connected ? { account_id: 'fixture-hub-user', display_name: 'Fixture Student', status: 'active', roles: ['student'] } : null,
  identities: connected ? [{
    identity_id: 'identity-1', login_id: 'fixture-login', role: 'student', person_id: 'fixture-student',
    name: 'Fixture Student', org_id: null, status: 'active',
  }] : [],
  capabilities: connected ? [
    {
      capability_id: 'course.submit', title: '提交课程项目', description: 'Submit a course project', type: 'skill', risk: 'write',
      requires_approval: true, identity_id: 'identity-1', identity_role: 'student', identity_name: 'Fixture Student',
      org_id: null, mcp_tool: null, skill: 'eduseed-student-submit', available: true,
    },
    {
      capability_id: 'course.challenge_read', title: '查看挑战', description: 'Read challenges', type: 'skill', risk: 'read',
      requires_approval: false, identity_id: 'identity-1', identity_role: 'student', identity_name: 'Fixture Student',
      org_id: null, mcp_tool: null, skill: 'eduseed-student-submit', available: true,
    },
  ] : [],
  connections: [],
  next_action: connected ? 'none' : 'connect',
});
const invoked = { reads: 0, signIns: 0 };
let window;
let eduConnected = false;
const packageEvent = () => window.webContents.send('packages:eduseed-bot-changed', {});
const authEvent = result => window.webContents.send('packages:auth-changed', { name: packageName, result });

async function installFixture() {
  const source = path.join(temporary, packageName);
  for (const skill of ['eduseed-student-submit', 'eduseed-teacher-publish']) {
    const directory = path.join(source, 'skills', skill);
    fs.mkdirSync(path.join(directory, 'scripts'), { recursive: true });
    fs.writeFileSync(path.join(directory, 'SKILL.md'), `---\nname: ${skill}\ndescription: Fixture skill\n---\n`);
    fs.writeFileSync(path.join(directory, 'scripts', 'runtime.js'), `
      module.exports = async ({ args }) => {
        if (process.env.EDUSEED_API_KEY !== 'fixture-student-access') throw new Error('expected fixture OAuth');
        if (args[0] === 'list-challenges') return { ok: true, challenges: [{ challenge_id: 'challenge-1', title: '合成挑战', deadline: '2026-12-31T15:59:00.000Z', status: 'published' }] };
        if (args[0] === 'submit-project') {
          const form = JSON.parse(args[1]);
          if (form.challengeId !== 'challenge-1' || form.isPublic !== false) throw new Error('preview mismatch');
          return { ok: true, submission_id: 'eduseed-submission-fixture' };
        }
        if (args[0] === 'list-my-submissions') {
          return { ok: true, submissions: [
            { submission_id: 'sub-20261215-0130-fixture-a', project_title: '发布链路测试-简单版-1211 · 最小可运行页面', status: 'needs_revision' },
            { submission_id: 'sub-20261214-0818-fixture-b', project_title: '个人作品集首页 E3 首版', status: 'checked' },
            { submission_id: 'sub-20261211-0552-fixture-c', project_title: '电信经营决策实训·挑战② 可运行验证页（测试提交）', status: 'accepted' },
          ] };
        }
        if (args[0] === 'get-challenge') {
          return { ok: true, challenge: {
            challenge_id: 'challenge-1', title: '合成挑战', deadline: '2026-12-31T15:59:00.000Z', status: 'published',
            brief: '这是一个用于验证看板与详情样式的合成挑战。', objective: '完成一个最小可运行页面，并留下可复核的过程记录。',
            deliverables: '作品页、过程复盘、自评。', rubric: '完整度 40%，可运行性 30%，复盘质量 30%。',
          } };
        }
        throw new Error('unexpected fixture command');
      };
    `);
  }
  fs.mkdirSync(path.join(source, 'ui'));
  fs.writeFileSync(path.join(source, 'ui', 'index.html'), '<!doctype html><title>EduSeed fixture</title>');
  fs.writeFileSync(path.join(source, 'manifest.json'), JSON.stringify({
    manifest_version: '1.0', kind: 'eduseed-course-plugin', name: { zh: 'EduSeed', en: 'EduSeed' },
    version: '0.7.11', skill_roots: ['skills'], ui: { entry: 'ui/index.html', commands: ['list-challenges', 'list-my-submissions', 'get-challenge', 'get-evaluation', 'submit-project'] },
    lifecycle: { removable: false, disableable: false },
    command_policy: {
      version: 1, confirm: 'required',
      write_commands: [
        { name: 'submit-project', when: 'always', role: 'student' },
        { name: 'publish-challenge', when: 'always', role: 'teacher' },
        { name: 'submit-review', when: 'always', role: 'both' },
      ],
    },
  }));
  const installed = await load('features/packages.ts').runPackageInstall(uid, { source, name: packageName });
  if (!installed.ok) throw new Error(`fixture package installation failed: ${installed.error}`);
}

ipcMain.handle('cogseed.env', () => ({ ok: true, platform: process.platform, isDev: true }));
ipcMain.handle('cogseed.ping', () => ({ ok: true }));
ipcMain.on('cogseed:bootI18n', event => { event.returnValue = { ok: true, lang: 'zh', tables }; });
ipcMain.handle('cogseed.invoke', async (event, { channel, payload = {} }) => {
  if (event.sender !== window?.webContents) throw new Error('unexpected sender');
  if (channel === 'personal_bot.list_bots') {
    const result = await load('ipc/personal-bot.ts').invokeHandlers[channel](payload, { userId: uid });
    return { ok: true, ...result };
  }
  if (channel === 'packages.list') return { ok: true, packages: load('features/packages.ts').listPackagesForUi(uid) };
  if (channel === 'edu.capabilities') {
    return load('features/edu_account/capabilities.ts').fetchEduCapabilities(uid);
  }
  if (channel === 'hub-account.start_login') {
    invoked.signIns++;
    return { ok: true, started: true };
  }
  if (channel === 'packages.ui.info') return load('features/plugin_ui.ts').pluginUiInfo(uid, payload.name);
  if (channel === 'packages.auth.disconnect') {
    if (payload.name !== packageName) throw new Error('unexpected plugin disconnect');
    const receipt = await load('features/eduseed_bot_lifecycle.ts').disconnectEduSeedBot(uid);
    eduConnected = false;
    authEvent('disconnected');
    packageEvent();
    return receipt;
  }
  if (channel === 'spaces.list') return { ok: true, spaces: [] };
  if (channel === 'config.getUiLanguage') return { ok: true, uiLanguage: 'zh' };
  if (channel === 'prefs.getOnboarding') return { ok: true, completed: true };
  if (channel === 'log.record') return { ok: true };
  const handler = load('ipc/eduseed-bot.ts').eduSeedBotHandlers[channel];
  if (!handler) return { ok: false, error: 'unsupported fixture channel' };
  try {
    const result = await handler(payload, { userId: uid });
    if (channel === 'eduseed.bot.read') invoked.reads++;
    if (channel === 'eduseed.bot.create' || channel === 'eduseed.bot.delete') packageEvent();
    return { ok: true, ...result };
  } catch (error) {
    return { ok: false, error: error.message, code: error.code };
  }
});

app.whenReady().then(async () => {
  session.defaultSession.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*'] },
    (_details, callback) => callback({ cancel: true }));
  load('features/users.ts').activateUser(uid);
  const originalFetch = global.fetch;
  global.fetch = (url, ...args) => {
    const href = String(url);
    if (href.endsWith('/api/edu/me/capabilities')) {
      return Promise.resolve(Response.json(capabilityDirectory(eduConnected)));
    }
    if (href === `${process.env.EDUSEED_PLATFORM_BASE_URL}/api/oauth/revoke`) {
      return Promise.resolve(Response.json({ ok: true, data: { revoked_sessions: 1 } }));
    }
    return originalFetch(url, ...args);
  };
  const expires = new Date(Date.now() + 3_600_000).toISOString();
  load('ipc/index.ts');
  window = new BrowserWindow({ show: false, width: 960, height: 720, webPreferences: {
    sandbox: true, contextIsolation: true, preload: path.join(root, 'src/main/preload.js'),
  } });
  const run = code => window.webContents.executeJavaScript(code, true);
  const node = selector => `document.querySelector(${JSON.stringify(selector)})`;
  const click = async selector => {
    await check(`control ready: ${selector}`, () => run(`Boolean(${node(selector)} && !${node(selector)}.disabled)`));
    await run(`${node(selector)}.click()`);
  };
  const check = async (label, predicate) => {
    for (let attempt = 0; attempt < 240; attempt++) {
      if (await predicate()) return;
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    const state = await run(`JSON.stringify({
      tabs: document.querySelector('[data-bot-connections-tab][aria-selected=true]')?.dataset.botConnectionsTab,
      error: document.querySelector('[role=alert]')?.textContent?.slice(0,120),
      plugin: !!document.querySelector('[data-edu-card]'),
      install: !!document.querySelector('[data-eduseed-install]')
    })`);
    throw new Error(`${label} ${state}`);
  };

  await window.loadFile(rendererEntry);
  await check('account menu visible', () => run(`Boolean(${node('#bot-account-menu-trigger')})`));
  await click('#bot-account-menu-trigger');
  if (await run(`Boolean(${node('[data-chip-action=eduseed]')})`)) throw new Error('Education BOT leaked into the account menu');
  if (await run(`Boolean(${node('[data-eduseed-assistant-badge]')})`)) throw new Error('Uncreated education assistant appeared in the directory');
  await click('#bot-account-menu-trigger');
  const store = load('features/plugin_oauth_store.ts');
  const attachAuthorization = () => {
    const result = store.writePluginOAuth(uid, packageName, {
      server_url: process.env.EDUSEED_PLATFORM_BASE_URL,
      hub_account_id: 'fixture-hub-user',
      tokens: {
        access_token: 'fixture-student-access', refresh_token: 'fixture-student-refresh',
        access_expires_at: expires, refresh_expires_at: expires, binding: { role: 'student', person_id: 'fixture-student' },
      },
    });
    if (result.ok) eduConnected = true;
    return result;
  };
  const openPlugin = async () => {
    await openBotModule(run, 'connections');
    await check('connections tabs', () => run(`Boolean(${node('[data-bot-connections-tab="plugins"]')})`));
    await click('[data-bot-connections-tab="plugins"]');
    const row = '[data-plugin-name="eduseed-course-client"]';
    await check('EduSeed installed row', () => run(`Boolean(${node(row)})`));
    await click(row);
    await check('EduSeed plugin details', () => run(`Boolean(${node('[data-plugin-auth]')})`));
  };
  await openBotModule(run, 'connections');
  await click('[data-bot-connections-tab="plugins"]');
  await check('EduSeed is available to install in the plugin page', () => run(`Boolean(${node('[data-eduseed-install]')})`));
  await installFixture();
  await openBotModule(run, 'workspace');
  await check('workspace replaced the plugin directory', () => run(`!${node('[data-edu-card]')}`));
  await openPlugin();
  await check('EduSeed shows the built-in platform without manual key UI', () => run(`
    !${node('[data-plugin-config-key]')}
      && !${node('[data-plugin-config-server]')}
      && !${node('[data-plugin-legacy-clear]')}
      && !/旧版密钥|旧版手工|API Key|迁移到联合授权/.test(document.body.textContent)
      && document.body.textContent.includes('https://eduseed-bot-fixture.invalid/edu')
  `));
  const denied = await run("window.cogseed.invoke('eduseed.bot.read', { botId: 'missing', action: { action: 'list-challenges' } })");
  if (denied.code !== 'E_EDUSEED_AUTH_REQUIRED') throw new Error('connected course data without OAuth');
  await click('[data-eduseed-hub-sign-in]');
  await check('the plugin can start Hub sign-in', () => invoked.signIns === 1);
  window.webContents.send('hub-account:login-result', { result: 'failure' });
  await check('failed sign-in stays in the plugin with feedback', () => run(`Boolean(${node('[data-plugin-auth-error]')})`));
  await click('[data-eduseed-hub-sign-in]');
  await check('the plugin can retry Hub sign-in', () => invoked.signIns === 2);
  load('features/hub_account/tokens.ts').saveHubSession(uid, {
    session_id: 'fixture-hub-session', access_token: 'fixture-hub-access', refresh_token: 'fixture-hub-refresh',
    access_expires_at: expires, refresh_expires_at: expires,
  });
  const hubState = load('features/hub_account/state.ts');
  hubState.writeHubAccountState(uid, { account_id: 'fixture-hub-user', account_status: 'active' });
  window.webContents.send('hub-account:login-result', { result: 'success' });
  await check('first connection offers Connect and explains subsequent creation', () => run(`
    ${node('[data-plugin-auth-start]')}?.textContent.trim() === '连接教育平台'
      && Boolean(${node('[data-eduseed-before-create]')})
      && !${node('[data-eduseed-create-bot]')}
      && !${node('[data-plugin-ui-package="eduseed-course-client"]')}
  `));
  if (!attachAuthorization().ok) throw new Error('fixture OAuth store unavailable');
  authEvent('success');
  await check('authorized plugin shows the create button', () => run(`Boolean(${node('[data-eduseed-create-bot]')})`));
  await check('capability catalog reaches the connection block', () => run(
    `Number(${node('[data-plugin-auth]')}?.dataset.eduCapabilities) >= 2`));
  await check('OAuth connection is connected and hides the legacy API key field', () => run(
    `${node('[data-edu-state]')}?.dataset.eduState === 'connected'
      && !${node('[data-plugin-config-key]')}`));
  await check('built-in EduSeed hides lifecycle actions', () => run(`
    !${node('[data-plugin-action="disable"]')}
      && !${node('[data-plugin-action="enable"]')}
      && !${node('[data-plugin-action="remove"]')}
      && Boolean(${node('.plugin-status.is-builtin')})
  `));
  await click('[data-eduseed-create-bot]');
  await check('creation confirmation', () => run(`Boolean(${node('#eduseed-bot-name')})`));
  await run(`${node('#eduseed-bot-intro')}.value = '课程项目辅导'; ${node('#eduseed-bot-instructions')}.value = '先确认课程要求。';`);
  await click('[data-eduseed-create-confirm]');
  await check('student workbench is a read-only board', () => run(`
    Boolean(${node('[data-eduseed-board="challenges"]')})
      && Boolean(${node('[data-eduseed-read="challenges"]')})
      && Boolean(${node('[data-eduseed-read="submissions"]')})
      && !${node('[data-eduseed-draft]')}
      && ${node('[data-eduseed-board="challenges"]')}?.textContent.includes('提交项目请直接与教育 BOT 对话')
  `));
  const botId = load('features/eduseed_bot.ts').readEduSeedBot(uid).bot?.id;
  if (!botId) throw new Error('No persisted BOT created');
  const shelf = `[data-assistant-shell-id="${botId}"]`;
  await check('education BOT appears on the normal shelf with a plugin badge and its introduction tooltip', () => run(`
    ${node(shelf + ' [data-eduseed-assistant-badge]')}?.textContent === '教育插件'
      && ${node(shelf)}?.getAttribute('title')?.includes('课程项目辅导')
  `));
  if (await run(`Boolean(${node('[data-eduseed-draft="publish-challenge"]')})`)) throw new Error('teacher controls visible for a student');
  await click('[data-eduseed-read="challenges"]');
  await check('read came from installed package', () => run(`${node('[data-eduseed-result]')}?.textContent.includes('合成挑战')`));
  await click('[data-eduseed-read="submissions"]');
  await check('submissions board rendered', () => run(`${node('[data-eduseed-result]')}?.textContent.includes('发布链路测试')`));
  await click('[data-eduseed-read="challenges"]');
  await check('challenge board restored', () => run(`${node('[data-eduseed-result]')}?.textContent.includes('合成挑战')`));
  await click('[data-eduseed-challenge="challenge-1"]');
  await check('challenge detail opened', () => run(`Boolean(${node('[data-eduseed-list="challenge"]')})`));
  await click('[data-eduseed-back]');
  await check('challenge board restored from detail', () => run(`Boolean(${node('[data-eduseed-board="challenges"]')}) && Boolean(${node('[data-eduseed-result]')}?.textContent.includes('合成挑战'))`));
  const readsBeforeRefresh = invoked.reads;
  await click('[data-eduseed-refresh]');
  await check('refresh re-reads the active board', () => run(`
    ${node('[data-eduseed-refresh]')}?.disabled === false
      && ${node('[data-eduseed-result]')}?.textContent.includes('合成挑战')
  `));
  if (invoked.reads <= readsBeforeRefresh) throw new Error('refresh did not re-read the course board');
  const bypass = await load('features/plugin_ui.ts').dispatchPluginUiInvoke(uid, packageName, 'runtime', {
    skill: 'eduseed-student-submit', command: 'list-challenges',
  });
  if (bypass.ok) throw new Error('EduSeed actions must go through the education BOT');
  hubState.writeHubAccountState(uid, { account_id: 'fixture-other-user' });
  const movedGrant = load('features/eduseed_bot.ts').readEduSeedBot(uid);
  if (movedGrant.connectionId || movedGrant.bot.state !== 'unbound') throw new Error('Previous Hub account grant remained active');
  hubState.writeHubAccountState(uid, { account_id: 'fixture-hub-user' });

  await openPlugin();
  await click('[data-plugin-auth-disconnect]');
  await check('disconnect confirmation', () => run(`Boolean(${node('[data-plugin-auth-disconnect-confirm]')})`));
  await click('[data-plugin-auth-disconnect-confirm]');
  await check('disconnection retained the sidebar bot', () => run(`Boolean(${node(shelf)}) && !${node('[data-plugin-auth-disconnect-confirm]')}`));
  await click(shelf);
  // 0.7.11 起：点教育助手进入对话（与其他助手一致），工作台由页头按钮显式打开。
  await check('sidebar opens education BOT in chat', () => run(`
    Boolean(${node('[data-eduseed-workbench]')}) && !${node('[data-eduseed-bot]')}
  `));
  await click('[data-eduseed-workbench]');
  await check('workbench opens with its unbound state', () => run(`Boolean(${node('[data-eduseed-bot] [data-eduseed-state]')})`));
  await check('education workbench keeps the current assistant and the shared sidebar', () => run(`
    ${node(shelf)}?.getAttribute('aria-current') === 'page' && !!${node('[data-bot-sidebar-collapse]')}
    && getComputedStyle(${node('main.workspace')}).borderRadius === '0px'`));
  await click('[data-bot-sidebar-collapse]');
  await check('education workbench collapses the directory', () => run(`!!${node('[data-bot-sidebar-expand]')}`));
  await click('[data-bot-sidebar-expand]');
  await openPlugin();
  if (load('features/eduseed_bot.ts').readEduSeedBot(uid).bot.state !== 'unbound') throw new Error('authorization did not disconnect');
  if (!attachAuthorization().ok) throw new Error('fixture OAuth reconnect failed');
  authEvent('success');
  await check('same identity opens the same bot', () => run(`Boolean(${node('[data-eduseed-open-bot]')})`));
  await click('[data-eduseed-open-bot]');
  await check('ready after reconnect', () => run(`Boolean(${node('[data-eduseed-read="challenges"]')})`));
  // The button is briefly enabled before the first tab's effect starts.
  // Require the reconnected course result as well as the settled action.
  await check('initial challenge read settled', () => run(`
    ${node('[data-eduseed-list="challenges"]')}?.textContent.includes('合成挑战')
    && ${node('[data-eduseed-delete]')}?.disabled === false
  `));
  await run(`${node('details:has([data-eduseed-delete])')}.open = true`);
  await click('[data-eduseed-delete]');
  await check('delete focuses the cancel button', () => run("document.activeElement?.hasAttribute('data-eduseed-delete-cancel')"));
  await click('[data-eduseed-delete-cancel]');
  if (!store.readPluginOAuth(uid, packageName).record.tokens) throw new Error('Cancel deleted authorization');
  await click('[data-eduseed-delete]');
  await click('[data-eduseed-delete-confirm]');
  await check('deletion removed the sidebar bot', () => run(`!${node(shelf)} && !${node('[data-eduseed-delete-confirm]')}`));
  if (store.readPluginOAuth(uid, packageName).record.tokens) throw new Error('Deletion retained active credentials');
  const recycled = (await load('features/recycle_bin.ts').listRecycleBatches(uid)).find(batch => batch.kind === 'agent');
  if (!recycled) throw new Error('No recycle-bin entry after deletion');
  const restored = await load('features/recycle_bin.ts').restoreRecycleBatch(uid, recycled.id);
  if (!restored.restored_paths.length) throw new Error('Could not restore the same BOT from the recycle bin');
  const restoredStatus = load('features/eduseed_bot.ts').readEduSeedBot(uid);
  if (restoredStatus.bot?.id !== botId || restoredStatus.bot.state !== 'unbound') {
    throw new Error('Restoring the BOT should restore its identity without restoring credentials');
  }
  console.log(JSON.stringify({ eduseed: 'passed', ...invoked }));
  app.exit(0);
}).catch(error => {
  console.error(error);
  app.exit(1);
});
app.on('will-quit', () => fs.rmSync(temporary, { recursive: true, force: true }));
