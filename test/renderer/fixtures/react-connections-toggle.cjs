const { openBotModule } = require('./bot-workbench-nav.cjs');
// Isolated W07-F1 fixture. Real connector/skill owners and temp account data;
// no external connector/network or real platform credentials.
const { app, BrowserWindow, ipcMain, session } = require('electron');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const root = path.resolve(__dirname, '../../..');
const rendererEntry = path.resolve(process.argv[2]);
const temporary = fs.mkdtempSync(path.join(process.argv[3], 'cogseed-react-connections-toggle-'));
process.env.COGSEED_WORKSPACE_ROOT = path.join(temporary, 'data');
process.env.COGSEED_VARIANT_BASE_DIR = path.join(temporary, 'variants');
process.env.NODE_ENV = 'test';
app.setPath('userData', path.join(temporary, 'electron'));
require('tsx/cjs');
require('tsx/esm/api').register();
const load = file => require(path.join(root, 'src/main', file));
const [shared, role] = process.argv.slice(3);
const uid = 'react-connections-toggle-' + role;
const otherUid = 'react-connections-toggle-other';
const connectorId = 'fixture-toggle-connector';
let skillId = '';
const tables = Object.fromEntries(['zh', 'en'].map(lang => [lang,
  JSON.parse(fs.readFileSync(path.join(root, `src/renderer/locales/${lang}.json`), 'utf8'))]));
const calls = { connectorLists: 0, skillLists: 0, connectorToggles: [], skillToggles: [] };
let window;
let delayConnectorToggleMs = 0;
let forceStaleConnector = false;
let remoteOnline = false;
let remoteEndpoint;
let probes = 0;
let attempts = 0;
let cancelled;

async function seed() {
  const registry = load('features/connectors/registry.ts');
  const enabled = load('features/component_enabled.ts');
  await registry.upsert(uid, {
    id: connectorId, display_name: 'Synthetic connector', origin: 'custom',
    transport: { kind: 'streamable-http', url: 'https://fixture-connector.invalid/mcp?synthetic=hidden' },
    status: { kind: 'connected', since: 1764547200000 }, enabled_subtools: null,
    tools_cache: [{ name: 'synthetic-tool', description: 'synthetic', inputSchema: { type: 'object' } }],
    tools_cached_at: 0, created_at: '2026-12-01T00:00:00.000Z', updated_at: '2026-12-01T00:00:00.000Z',
  });
  enabled.setConnectorEnabled(uid, connectorId, false);
  const skill = await load('features/skills.ts').createCustomSkillForUser(uid, 'toggle-custom-skill', 'Synthetic toggle-only skill');
  if (!skill) throw new Error('custom skill seed failed');
  skillId = skill.id;
  load('features/skills.ts').setSkillEnabledForUser(uid, skillId, false);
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
  if (channel === 'p3394.external.list') return { ok: true, entries: [], gateways: [], peers: remoteOnline
    ? [{ agent_id: 'fixture-peer', online: true, disabled: false, endpoints: [remoteEndpoint] }] : [] };
  if (['p3394.remote.list', 'p3394.remote.add', 'p3394.remote.update', 'p3394.remote.test'].includes(channel)) {
    if (channel === 'p3394.remote.test') {
      probes++;
      if (Object.keys(payload).join() !== 'id') throw new Error('Probe must use only the stored node id');
    }
    const { p3394ExternalHandlers } = load('ipc/p3394_external.ts');
    return p3394ExternalHandlers[channel](payload);
  }
  if (channel === 'connectors.catalog') {
    return { catalog: [{ id: 'github', display_name: 'GitHub', auth_mode: 'server_bridge' }] };
  }
  if (channel === 'connectors.start_oauth') {
    const attempt_id = 'attempt-' + ++attempts;
    if (attempts === 2) {
      // Both events beat the IPC receipt. The first is a late outcome from the cancelled attempt.
      const emit = (id, result, code) => window.webContents.send('connectors:oauth-result', {
        catalog_id: payload.catalog_id, attempt_id: id, result, code,
      });
      emit('attempt-1', 'success');
      emit(attempt_id, 'failure', 'flow_timeout');
    }
    return { started: true, attempt_id };
  }
  if (channel === 'connectors.cancel_oauth') {
    cancelled = payload;
    return { cancelled: true };
  }
  if (channel === 'connectors.list') {
    calls.connectorLists += 1;
    const result = await load('ipc/connectors.ts').invokeHandlers['connectors.list']({}, { userId: uid });
    if (forceStaleConnector) return { instances: result.instances.map(row => row.id === connectorId ? { ...row, enabled: true } : row) };
    return result;
  }
  if (channel === 'skills.list') {
    calls.skillLists += 1;
    const originalHomedir = os.homedir;
    os.homedir = () => temporary;
    try { return { skills: await load('features/skills.ts').listSkillsForLibrary(uid) }; } finally { os.homedir = originalHomedir; }
  }
  if (channel === 'connectors.set_enabled') {
    calls.connectorToggles.push({ ...payload });
    if (delayConnectorToggleMs > 0) {
      const delay = delayConnectorToggleMs; delayConnectorToggleMs = 0;
      await new Promise(resolve => setTimeout(resolve, delay));
    }
    return load('ipc/connectors.ts').invokeHandlers['connectors.set_enabled'](payload, { userId: uid });
  }
  if (channel === 'skills.setEnabled') {
    calls.skillToggles.push({ ...payload });
    load('features/skills.ts').setSkillEnabledForUser(uid, String(payload?.id || ''), payload?.enabled === true);
    return { ok: true, enabled: payload?.enabled === true };
  }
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
    await waitFor('rail', () => run(`Boolean(${query('#bot-account-menu-trigger')})`));
    if (role === 'peer') {
      const { P3394HttpChannel } = load('features/p3394_bridge/http-channel.ts');
      const peer = new P3394HttpChannel('fixture-peer', {
        listen: { host: '127.0.0.1', port: 0 }, authToken: 'fixture-only-token',
      });
      peer.setLocalManifest({ identity: { agent_id: 'fixture-peer' } });
      await peer.listen();
      let served = false;
      peer.server.on('request', req => {
        if (req.url === '/p3394/manifest' && req.headers.authorization === 'Bearer fixture-only-token') served = true;
      });
      fs.writeFileSync(path.join(shared, 'binding'), String(peer.server.address().port));
      fs.renameSync(path.join(shared, 'binding'), path.join(shared, 'port'));
      try {
        await waitFor('caller completed', () => fs.existsSync(path.join(shared, 'done')), 52000);
        const savedNodes = load('features/p3394_bridge/remote-nodes.ts').listRemoteNodes().nodes.length;
        report.peer = { served, savedNodes };
      } finally { await peer.close(); }
      window.destroy();
      console.log(JSON.stringify(report.peer));
      return app.exit(0);
    }
    await waitFor('second Electron renderer and local channel', () => fs.existsSync(path.join(shared, 'port')));
    remoteEndpoint = 'http://127.0.0.1:' + Number(fs.readFileSync(path.join(shared, 'port'), 'utf8'));
    await openBotModule(run, 'connections');
    await waitFor('connections page', () => run(`Boolean(${query('[data-connections-page]')})`));
    await click('[data-bot-connections-tab="external"]');
    await waitFor('external agent catalogue', () => run(`Boolean(${query('[data-external-remote-open]')})`));
    await click('[data-external-remote-open]');
    await run(`(() => {
      ${query('[data-external-remote-label]')}.value = 'Fixture Remote';
      ${query('[data-external-remote-endpoint]')}.value = ${JSON.stringify(remoteEndpoint)};
      ${query('[data-external-remote-identity]')}.value = 'fixture-peer';
      ${query('[data-external-remote-token]')}.value = 'fixture-only-token';
    })()`);
    await click('[data-external-remote-submit]');
    await waitFor('remote registration persisted without online status', () =>
      run(`Boolean(${query('[data-external-remote-state="waiting"]')})`));
    const { listRemoteNodes } = load('features/p3394_bridge/remote-nodes.ts');
    pass('remote config is read from the existing host store', listRemoteNodes().nodes.some(row =>
      row.endpoint === remoteEndpoint && row.expected_identity === 'fixture-peer'));
    const edit = '[data-remote-edit]';
    const probe = '[data-remote-test]';
    const label = '[data-external-remote-label]';
    const address = '[data-external-remote-endpoint]';
    const identity = '[data-external-remote-identity]';
    const token = '[data-external-remote-token]';
    const submit = '[data-external-remote-submit]';
    const set = (selector, value) => run(query(selector) + '.value = ' + JSON.stringify(value));
    const openEditor = async () => {
      await click(edit);
      await waitFor('remote edit', () => run('Boolean(' + query(token) + ')'));
      pass('edit never repopulates secrets', await run(query(token) + ".value === ''"));
    };
    const save = async () => {
      await click(submit);
      await waitFor('node saved', () => run('!' + query(submit) + ' && !' + query(edit) + '?.disabled'));
    };
    await openEditor();
    await set(address, 'http://127.0.0.1:1');
    await click(submit);
    await waitFor('new origin requires a new credential', () => run(query('dialog [role=alert]') + "?.textContent.includes('重新填写')"));
    pass('invalid address move does not change the store', listRemoteNodes().nodes[0].endpoint === remoteEndpoint);
    await set(address, remoteEndpoint);
    await set(label, 'Updated peer');
    await set(identity, 'other-peer');
    await save();
    await click(probe);
    await waitFor('reject incorrect identity', () => run(query('[data-external-agents-page] [role=alert]') + "?.textContent.includes('身份')"));
    pass('wrong peer did not become online', await run('Boolean(' + query('[data-external-remote-state=waiting]') + ')'));
    await openEditor();
    await set(identity, 'fixture-peer');
    await save();
    await run('(() => { const button = ' + query(probe) + '; button.click(); button.click(); })()');
    await waitFor('verified manifest from second Electron process', () =>
      run(query('[data-external-agents-page] [role=status]') + "?.textContent.includes('fixture-peer')"));
    pass('handshake is not execution authority', probes === 2 && listRemoteNodes().nodes[0].label === 'Updated peer'
      && await run('Boolean(' + query('[data-external-remote-state=waiting]') + ')'));
    remoteOnline = true;
    await click('[data-external-refresh]');
    await waitFor('matching peer changes registration to online', () =>
      run(`Boolean(${query('[data-external-remote-state="online"]')})`));
    pass('online display requires peer directory evidence', true);
    await click('[data-bot-connections-tab="mcp"]');
    await waitFor('connector card', () => run(`Boolean(${query(`[data-connector-id="${connectorId}"]`)})`));
    const start = '[data-connector-connect="github"]';
    await waitFor('available connector', () => run('Boolean(' + query(start) + ')'));
    await click(start);
    await waitFor('cancellable attempt', () => run(query('[data-connector-cancel]') + '?.disabled === false'));
    await click('[data-connector-cancel]');
    await waitFor('return to catalog', () => run('Boolean(' + query('[data-connector-notice=cancelled]') + ')'));
    pass('cancel targets the active attempt', cancelled.catalog_id === 'github' && cancelled.attempt_id === 'attempt-1');
    await click(start);
    await waitFor('expired retry', () => run('Boolean(' + query('[data-connector-notice=timeout]') + ')'));
    pass('late success does not complete a retry', attempts === 2 && await run('!' + query('[data-connector-id=github]')));
    pass('disabled connector and connection state are separate', await run(`${query(`[data-connector-enabled]`)}?.textContent.includes('已停用') && ${query(`[data-connector-id="${connectorId}"]`)}?.textContent.includes('已连接')`));
    await click(`[data-connector-id="${connectorId}"] [data-connector-toggle]`);
    await waitFor('connector confirm', () => run(`Boolean(${query('[data-connection-toggle-dialog="connector"]')})`));
    await run(`(() => { const button = ${query('[data-connection-toggle-confirm]')}; button.click(); button.click(); })()`);
    await waitFor('connector receipt', () => run(`Boolean(${query('[data-mcp-toggle-receipt]')})`));
    const connectorOwner = load('features/component_enabled.ts').isConnectorEnabled(uid, connectorId);
    pass('connector enable uses the original writer and reads back', connectorOwner === true && calls.connectorToggles.length === 1 && await run(`${query('[data-mcp-toggle-receipt]')}?.textContent.includes('已启用')`));

    forceStaleConnector = true;
    await click(`[data-connector-id="${connectorId}"] [data-connector-toggle]`);
    await waitFor('stale connector confirm', () => run(`Boolean(${query('[data-connection-toggle-dialog="connector"]')})`));
    await click('[data-connection-toggle-confirm]');
    await waitFor('connector readback mismatch', () => run(`Boolean(${query('[data-connection-toggle-error]')})`));
    forceStaleConnector = false;
    pass('owner list readback is required for connector success', await run(`!${query('[data-mcp-toggle-receipt]')}`));
    await click('[data-connection-toggle-cancel]');

    await click('[data-bot-connections-tab="skills"]');
    await waitFor('custom skill card', () => run(`Boolean(${query(`[data-skill-id="${skillId}"]`)})`));
    pass('skill refresh has a contextual accessible label and tooltip', await run(`
      ${query('[data-skills-refresh]')}?.getAttribute('aria-label') === '刷新技能目录'
        && ${query('[data-skills-refresh]')}?.title === '刷新技能目录'`));
    pass('custom skill source and disabled state are visible', await run(`${query(`[data-skill-id="${skillId}"]`)}?.textContent.includes('自定义') && ${query(`[data-skill-id="${skillId}"] [data-skill-enabled]`)}?.textContent.includes('已停用')`));
    pass('skill card exposes one visible state and an accessible toggle action', await run(`(() => {
      const card = ${query(`[data-skill-id="${skillId}"]`)};
      const toggle = card?.querySelector('[data-skill-toggle]');
      return (card?.textContent.match(/已停用/g) || []).length === 1
        && toggle?.getAttribute('aria-label')?.includes(card.querySelector('h4').textContent);
    })()`));
    const evidence = process.env.COGSEED_SKILL_EVIDENCE_DIR;
    if (evidence) {
      fs.mkdirSync(evidence, { recursive: true });
      await run('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
      fs.writeFileSync(path.join(evidence, 'skills-desktop.png'), (await window.webContents.capturePage()).toPNG());
    }
    await click(`[data-skill-id="${skillId}"] [data-skill-toggle]`);
    await waitFor('skill confirm', () => run(`Boolean(${query('[data-connection-toggle-dialog="skill"]')})`));
    await click('[data-connection-toggle-confirm]');
    await waitFor('skill receipt', () => run(`Boolean(${query('[data-skills-toggle-receipt]')})`));
    const skill = (await load('features/skills.ts').listSkillsForLibrary(uid)).find(row => row.id === skillId);
    pass('custom skill enable uses original writer and reads back', calls.skillToggles.length === 1 && skill?.source === 'custom' && skill.enabled === true);

    // Disable the connector while its response is delayed, leave the tab, and
    // return: no old dialog result may paint into the new tab.
    await click('[data-bot-connections-tab="mcp"]');
    await waitFor('connector returned', () => run(`Boolean(${query(`[data-connector-id="${connectorId}"]`)})`));
    delayConnectorToggleMs = 700;
    await click(`[data-connector-id="${connectorId}"] [data-connector-toggle]`);
    await waitFor('late connector confirm', () => run(`Boolean(${query('[data-connection-toggle-dialog="connector"]')})`));
    await click('[data-connection-toggle-confirm]');
    await click('[data-bot-connections-tab="skills"]');
    await waitFor('left connector tab during toggle', () => run(`Boolean(${query('[data-skills]')})`));
    await new Promise(resolve => setTimeout(resolve, 900));
    pass('late connector response does not paint into another tab', await run(`!${query('[data-connection-toggle-dialog]')}`));

    load('features/users.ts').activateUser(otherUid);
    window.webContents.send('hub-account:login-result', { result: 'success' });
    await waitFor('account reset', () => run(`!${query('[data-connections-page]')}`));
    pass('account switch clears the connection catalog', true);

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
