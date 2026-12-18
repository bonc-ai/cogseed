const { openBotModule } = require('./bot-workbench-nav.cjs');
// Isolated React desktop plugin iframe fixture. The real package registry/installer,
// protocol resolver, bridge and packages.ui.invoke owner are used; only the
// package's platform work is synthetic and the network is blocked.
const { app, BrowserWindow, ipcMain, protocol, session } = require('electron');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const root = path.resolve(__dirname, '../../..');
const rendererEntry = path.resolve(process.argv[2]);
const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'cogseed-react-plugin-iframe-'));
process.env.COGSEED_WORKSPACE_ROOT = path.join(temporary, 'data');
process.env.COGSEED_VARIANT_BASE_DIR = path.join(temporary, 'variants');
process.env.NODE_ENV = 'test';
app.setPath('userData', path.join(temporary, 'electron'));
require('tsx/cjs');
require('tsx/esm/api').register();
protocol.registerSchemesAsPrivileged([{
  scheme: 'cogseed-plugin',
  privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true },
}]);
const load = file => require(path.join(root, 'src/main', file));
const uid = 'react-plugin-iframe-fixture';
const otherUid = 'react-plugin-iframe-other';
const packageName = 'iframe-fixture';
const noUiName = 'iframe-no-ui';
const platformUrl = 'https://iframe-fixture.invalid';
const fixtureKey = 'synthetic-iframe-key-acceptance';
const tables = Object.fromEntries(['zh', 'en'].map(lang => [lang,
  JSON.parse(fs.readFileSync(path.join(root, `src/renderer/locales/${lang}.json`), 'utf8'))]));
let window;
let delayNextInvoke = false;
const calls = { invoke: [], denied: [], installs: [] };

function writePackageSource(name, withUi) {
  const dir = path.join(temporary, 'sources', name);
  fs.mkdirSync(path.join(dir, 'ui'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'SKILL.md'), `---\nname: ${name}\ndescription: Synthetic iframe package.\n---\n`);
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify({
    manifest_version: '1.0', name: { en: name, zh: name }, version: '1.0.0',
    ...(withUi ? { ui: { entry: 'ui/index.html', commands: ['health'] } } : {}),
  }));
  if (withUi) {
    fs.mkdirSync(path.join(dir, 'scripts'));
    fs.writeFileSync(path.join(dir, 'scripts', 'runtime.js'),
      "module.exports = async () => ({ health: 'iframe-health-ok', credential: process.env.EDUSEED_API_KEY });\n");
    fs.writeFileSync(path.join(dir, 'ui', 'index.html'), `<!doctype html><html><body>
<div id="result">loading</div>
<button id="run">Health check</button><div id="health"></div>
<script src="/__cogseed/plugin-bridge.js"></script>
<script>
document.getElementById('run').onclick = async function(){
  const node = document.getElementById('health');
  try {
    const denied = await window.cogseedPlugin.invoke('runtime', { skill: '${name}', command: 'undeclared', args: {} }).then(() => false, () => true);
    const result = await window.cogseedPlugin.invoke('runtime', { skill: '${name}', command: 'health', args: {} });
    node.textContent = JSON.stringify({ denied, result });
  } catch (e) { node.textContent = 'error:' + String(e && e.message || e); }
};
(async function(){
  try {
    const info = await window.cogseedPlugin.invoke('get-info', { name: 'forged-package' });
    document.getElementById('result').textContent = 'info:' + (info && info.name || '');
    try {
      await window.cogseedPlugin.invoke('save-config', { api_key: 'must-not-forward' });
    } catch (e) { /* host rejects config writes */ }
    parent.postMessage({ __cogseedPlugin: true, type: 'invoke', id: 'dup-host-id', method: 'get-info', params: {} }, '*');
    parent.postMessage({ __cogseedPlugin: true, type: 'invoke', id: 'dup-host-id', method: 'get-info', params: {} }, '*');
  } catch (e) {
    document.getElementById('result').textContent = 'error:' + String(e && e.message || e);
  }
})();
</script></body></html>`);
  } else {
    fs.writeFileSync(path.join(dir, 'ui', 'index.html'), '<!doctype html><title>not exposed</title>');
  }
  return dir;
}

async function seedPackages() {
  const packages = load('features/packages.ts');
  for (const [name, withUi] of [[packageName, true], [noUiName, false]]) {
    const source = writePackageSource(name, withUi);
    const installed = await packages.runPackageInstall(uid, { source, name });
    calls.installs.push({ name, installed });
    if (!installed.ok) throw new Error(`package install failed for ${name}: ${installed.error}`);
  }
  global.fetch = async url => {
    if (!String(url).startsWith(`${platformUrl}/`)) throw new Error('unexpected isolated platform request');
    return Response.json({ ok: true, role: 'student', person_id: 'iframe-fixture-user' });
  };
  const configured = await load('features/plugin_ui.ts').savePluginRuntimeConfig(uid, packageName, {
    role: 'student', api_key: fixtureKey, server_url: platformUrl,
  });
  if (!configured.ok) throw new Error('fixture plugin configuration failed');
}

ipcMain.handle('cogseed.env', () => ({ ok: true, platform: process.platform, isDev: true }));
ipcMain.handle('cogseed.ping', () => ({ ok: true }));
ipcMain.on('cogseed:bootI18n', event => { event.returnValue = { ok: true, lang: 'zh', tables }; });
ipcMain.handle('cogseed.invoke', async (event, { channel, payload }) => {
  if (event.sender !== window?.webContents) throw new Error('unexpected sender');
  if (channel === 'personal_bot.list_bots') return { ok: true, bots: [{ agent_id: 'fixture-assistant', name: 'Fixture assistant', description: '', enabled: true }], hidden_agent_ids: [] };
  if (channel === 'spaces.list') return { ok: true, spaces: [] };
  if (channel === 'config.getUiLanguage') return { ok: true, uiLanguage: 'zh' };
  if (channel === 'prefs.getOnboarding') return { ok: true, completed: true };
  if (channel === 'log.record') return { ok: true };
  if (channel === 'packages.list') return { ok: true, packages: load('features/packages.ts').listPackagesForUi(uid) };
  if (channel === 'packages.action') {
    return load('features/packages.ts').runPackageCommand(uid, payload.command, payload.name);
  }
  if (channel === 'packages.ui.info') {
    return load('features/plugin_ui.ts').pluginUiInfo(uid, String(payload?.name || ''));
  }
  if (channel === 'packages.ui.invoke') {
    calls.invoke.push({ name: String(payload?.name || ''), method: String(payload?.method || ''), params: payload?.params });
    if (delayNextInvoke) {
      delayNextInvoke = false;
      await new Promise(resolve => setTimeout(resolve, 250));
    }
    // Keep the first duplicate request occupied long enough for the second one
    // to reach the host while its ID is still pending.
    if (payload?.method === 'get-info' && payload?.params && typeof payload.params === 'object'
      && Object.keys(payload.params).length === 0) await new Promise(resolve => setTimeout(resolve, 150));
    return load('features/plugin_ui.ts').dispatchPluginUiInvoke(uid, String(payload?.name || ''), String(payload?.method || ''), payload?.params);
  }
  if (channel === 'packages.ui.save-config') {
    calls.denied.push({ channel, payload });
    return { ok: false, error: 'save-config must not be forwarded from an iframe' };
  }
  return { ok: false, error: `unsupported isolated channel: ${channel}` };
});
app.whenReady().then(async () => {
  session.defaultSession.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*'] }, (_details, callback) => callback({ cancel: true }));
  load('features/users.ts').activateUser(uid);
  await seedPackages();
  protocol.handle('cogseed-plugin', async request => {
    try {
      const url = new URL(request.url);
      const name = url.host.toLowerCase();
      const rel = (url.pathname || '').replace(/^\/+/, '').split('/').map(part => decodeURIComponent(part)).join('/');
      const ui = load('features/plugin_ui.ts');
      if (rel === ui.PLUGIN_BRIDGE_RELPATH) {
        return new Response(ui.PLUGIN_BRIDGE_JS, { headers: { 'Content-Type': 'text/javascript; charset=utf-8' } });
      }
      const resolved = ui.resolvePluginUiFile(uid, name, rel);
      if (!resolved.ok) return new Response(String(resolved.error || resolved.code || 'not found'), { status: 404 });
      return new Response(fs.readFileSync(resolved.absPath), { headers: { 'Content-Type': resolved.mime } });
    } catch (error) {
      return new Response(String(error), { status: 500 });
    }
  });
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
    await waitFor('rail', () => run(`Boolean(${query('#bot-account-menu-trigger')})`));
    await openBotModule(run, 'connections');
    await click('[data-bot-connections-tab="plugins"]');
    await waitFor('plugin page', () => run(`Boolean(${query('[data-plugin-name]')})`));
    await waitFor('iframe fixture package', () => run(`Boolean(${query('[data-plugin-name="iframe-fixture"]')})`));
    delayNextInvoke = true;
    await click('[data-plugin-name="iframe-fixture"]');
    await waitFor('iframe host loading', () => run(`Boolean(${query('[data-plugin-ui-host]')})`));
    await waitFor('iframe loaded', () => run(`Boolean(${query('[data-plugin-ui-frame]')})`));
    await waitFor('normal bridge invocation', () => calls.invoke.some(call => call.method === 'get-info' && call.name === packageName));
    pass('normal plugin invocation is forwarded with host-bound package', calls.invoke.every(call => call.name === packageName) && calls.invoke.some(call => call.method === 'get-info'));
    pass('iframe has the exact package origin', await run(`${query('[data-plugin-ui-frame]')}?.dataset.pluginUiOrigin === 'cogseed-plugin://iframe-fixture'`));
    const beforeForged = calls.invoke.length;
    await run(`window.postMessage({ __cogseedPlugin: true, type: 'invoke', id: 'forged-window', method: 'get-info', params: {} }, '*')`);
    await new Promise(resolve => setTimeout(resolve, 100));
    pass('forged main-frame message is rejected', calls.invoke.length === beforeForged);
    await run(`window.dispatchEvent(new MessageEvent('message', { source: ${query('[data-plugin-ui-frame]')}.contentWindow,
      origin: 'cogseed-plugin://other', data: { __cogseedPlugin: true, type: 'invoke', id: 'bad-origin', method: 'get-info' } }))`);
    pass('a matching window with another origin has no bridge access', calls.invoke.length === beforeForged);

    // Leave the detail view, then open another package. The old frame must be
    // removed and its late result discarded; the plugin list stays the source
    // of package switching.
    await click('[data-plugin-back]');
    await waitFor('plugin list after leaving detail', () => run(`!${query('[data-plugin-detail]')}`));
    await click('[data-plugin-name="iframe-no-ui"]');
    await waitFor('no-UI package selected', () => run(`Boolean(${query('[data-plugin-ui-unavailable="no-entry"]')})`));
    await new Promise(resolve => setTimeout(resolve, 350));
    pass('switching packages removes the old iframe', await run(`!${query('[data-plugin-ui-frame]')}`));
    await click('[data-plugin-back]');
    await waitFor('plugin list after no-UI detail', () => run(`!${query('[data-plugin-detail]')}`));
    await click('[data-plugin-name="iframe-fixture"]');
    await waitFor('second iframe loaded', () => run(`Boolean(${query('[data-plugin-ui-frame]')})`));
    await waitFor('second plugin invocation', () => calls.invoke.filter(call => call.method === 'get-info').length >= 2);
    await waitFor('duplicate request observed', () => calls.invoke.filter(call => call.method === 'get-info').length >= 3);
    await new Promise(resolve => setTimeout(resolve, 100));
    pass('save-config is not forwarded to the plugin lane', calls.denied.length === 0);
    pass('duplicate request id is dispatched only once', calls.invoke.filter(call => call.method === 'get-info').length === 3);
    pass('switching packages keeps the current package host', await run(`${query('[data-plugin-ui-host]')}?.dataset.pluginUiPackage === 'iframe-fixture' && ${query('[data-plugin-ui-frame]')}?.dataset.pluginUiOrigin === 'cogseed-plugin://iframe-fixture'`));
    const pluginFrame = window.webContents.mainFrame.frames.find(frame => frame.url.startsWith('cogseed-plugin://iframe-fixture/'));
    if (!pluginFrame) throw new Error('plugin frame was not loaded');
    await waitFor('get-info result reached the real frame', () => pluginFrame.executeJavaScript(`document.getElementById('result').textContent === 'info:iframe-fixture'`));
    pass('app preload is absent in the plugin frame', await pluginFrame.executeJavaScript('typeof window.cogseed === "undefined"'));
    await pluginFrame.executeJavaScript(`document.getElementById('run').click()`);
    await waitFor('plugin runtime result reached the real frame', () => pluginFrame.executeJavaScript(`document.getElementById('health').textContent !== ''`));
    const health = await pluginFrame.executeJavaScript(`document.getElementById('health').textContent`);
    pass('only the declared command reached the original skill runner', calls.invoke.filter(call => call.method === 'runtime').length === 1
      && health.includes('iframe-health-ok') && health.includes('"denied":true'));
    pass('runtime result redacts the synthetic token in the child frame', health.includes('***REDACTED***') && !health.includes(fixtureKey));
    const evidence = process.env.COGSEED_PLUGIN_EVIDENCE_DIR;
    if (evidence) {
      fs.mkdirSync(evidence, { recursive: true });
      await run(`${query('[data-plugin-ui-host]')}.scrollIntoView({ block: 'end' })`);
      await run('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
      const image = await window.webContents.capturePage();
      fs.writeFileSync(path.join(evidence, 'plugin-iframe-macos.png'), image.toPNG());
    }

    // Disabling the package removes the iframe through the real package owner.
    await click('[data-plugin-action="disable"]');
    await waitFor('disabled iframe removed', () => run(`!${query('[data-plugin-ui-frame]')} && Boolean(${query('[data-plugin-ui-unavailable="disabled"]')})`));
    pass('disable removes the iframe and exposes disabled state', true);

    // Re-enable and uninstall through the real package writer; both the frame
    // and the detail must disappear when the selected package is gone.
    await click('[data-plugin-action="enable"]');
    await waitFor('re-enabled iframe', () => run(`Boolean(${query('[data-plugin-ui-frame]')})`));
    await click('[data-plugin-action="remove"]');
    await waitFor('remove confirmation', () => run(`Boolean(${query('[data-plugin-remove-confirm]')})`));
    await click('[data-plugin-remove-confirm]');
    await waitFor('package uninstalled', () => run(`!${query('[data-plugin-name="iframe-fixture"]')} && !${query('[data-plugin-ui-host]')}`));
    pass('uninstall removes the iframe host', true);

    // Keep a host present through a no-UI package so route/account teardown
    // remains observable after the iframe package is gone.
    await click('[data-plugin-name="iframe-no-ui"]');
    await waitFor('no-UI host for teardown', () => run(`Boolean(${query('[data-plugin-ui-host]')})`));

    // Route and account changes tear down the host; re-entry does not restore a stale frame.
    await openBotModule(run, 'task', 'fixture-assistant');
    await waitFor('route changed', () => run(`!${query('[data-plugin-ui-host]')}`));
    pass('route change removes the iframe host', true);
    await openBotModule(run, 'connections');
    await click('[data-bot-connections-tab="plugins"]');
    await waitFor('plugin page reentered', () => run(`Boolean(${query('[data-plugin-name="iframe-no-ui"]')})`));
    await click('[data-plugin-name="iframe-no-ui"]');
    await waitFor('no-UI host after reentry', () => run(`Boolean(${query('[data-plugin-ui-host]')})`));
    load('features/users.ts').activateUser(otherUid);
    window.webContents.send('hub-account:login-result', { result: 'success' });
    await waitFor('account reset', () => run(`!${query('[data-plugin-ui-host]')}`));
    pass('account switch clears the iframe host', true);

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
