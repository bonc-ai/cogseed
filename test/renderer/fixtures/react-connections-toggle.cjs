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
let localState = 'stopped';
let localStarts = 0;
const localGateway = { cli: 'codex', running: true, agent_id: 'codex', pid: 42, port: 4545 };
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
    tools_cache: Array.from({ length: 12 }, (_, index) => ({
      name: index === 7 ? 'long_tool_' + 'nested_'.repeat(12) : `synthetic-tool-${index + 1}`, description: 'synthetic', inputSchema: { type: 'object' },
    })),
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
  if (channel === 'spaces.list' || channel === 'personal_bot.workspaces_list') return { ok: true, spaces: [] };
  if (channel === 'config.getUiLanguage') return { ok: true, uiLanguage: 'zh' };
  if (channel === 'prefs.getOnboarding') return { ok: true, completed: true };
  if (channel === 'log.record') return { ok: true };
  if (channel === 'p3394.external.start') {
    localStarts++;
    if (payload.cli !== 'codex') throw new Error('Unexpected local CLI');
    localState = 'mismatch';
    return { ok: true, gateway: localGateway };
  }
  if (channel === 'p3394.external.list') {
    if (localState === 'error') throw new Error('synthetic read failure');
    const peers = remoteOnline
      ? [{ agent_id: 'fixture-peer', online: true, disabled: false, endpoints: [remoteEndpoint] }] : [];
    if (localState !== 'stopped') peers.push({
      agent_id: 'codex', online: localState !== 'offline', disabled: localState === 'disabled',
      endpoints: [localState === 'mismatch' ? 'http://127.0.0.1:4546' : 'http://127.0.0.1:4545'],
    });
    return { ok: true, entries: [{ type: 'codex', available: true, version: '1.0' }, { type: 'claude', available: true, version: '2.0' }],
      gateways: localState === 'stopped' ? [] : [localGateway], peers };
  }
  if (['p3394.remote.list', 'p3394.remote.add', 'p3394.remote.update', 'p3394.remote.test'].includes(channel)) {
    if (channel === 'p3394.remote.test') {
      probes++;
      if (Object.keys(payload).join() !== 'id') throw new Error('Probe must use only the stored node id');
    }
    const { p3394ExternalHandlers } = load('ipc/p3394_external.ts');
    return p3394ExternalHandlers[channel](payload);
  }
  if (channel === 'connectors.catalog') {
    return { catalog: [
      { id: 'github', display_name: 'GitHub', auth_mode: 'server_bridge' },
      { id: 'fixture-disabled', display_name: 'Notes', auth_mode: 'server_bridge', availability: 'visible_disabled' },
    ] };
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
  if (channel === 'connectors.remove') {
    return load('ipc/connectors.ts').invokeHandlers['connectors.remove'](payload, { userId: uid });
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
  async function checkLayout(page, selector) {
    const original = window.getContentSize();
    for (const width of [1280, 720]) {
      window.setContentSize(width, original[1]);
      await waitFor('window width', () => run(`window.innerWidth === ${width}`));
      await run('new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)))');
      pass(`${page} fits at ${width}`, await run(`(() => {
        const root = ${query(selector)};
        const boxes = [root, ...root.querySelectorAll('article, [data-connector-tool], .external-agent-row')];
        return boxes.every(box => box.clientWidth > 0 && box.scrollWidth <= box.clientWidth + 1);
      })()`));
      const dir = process.env.COGSEED_CONNECTIONS_EVIDENCE;
      if (dir) {
        fs.mkdirSync(dir, { recursive: true });
        await run(`Promise.allSettled(document.querySelector('[data-connections-page]').getAnimations({ subtree: true })
          .filter(animation => animation.effect.getTiming().iterations !== Infinity).map(animation => animation.finished)).then(() => true)`);
        fs.writeFileSync(path.join(dir, `${page}-${width}.png`), (await window.webContents.capturePage()).toPNG());
      }
    }
    window.setContentSize(...original);
  }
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
    const startLocal = '[data-external-local-start="codex"]';
    await waitFor('detected Codex', () => run(`Boolean(${query(startLocal)})`));
    await run(`(() => { const button = ${query(startLocal)}; button.click(); button.click(); })()`);
    await waitFor('different port is not the managed gateway', () => run(`Boolean(${query('[data-external-local-state=waiting]')})`));
    pass('one start for a double click', localStarts === 1);
    for (const state of ['offline', 'disabled', 'online', 'error', 'online']) {
      localState = state;
      await click('[data-external-refresh]');
      const selector = state === 'error' ? '[data-external-agents-page] [role=alert]' : `[data-external-local-state="${state}"]`;
      await waitFor('gateway state ' + state, () => run(`Boolean(${query(selector)})`));
      if (state === 'error') pass('read failure removes stale online status', await run(`!${query('[data-external-local-state=online]')}`));
    }
    pass('local and remote use the same connection states', await run(`Boolean(${query('[data-external-access-hint]')})`));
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
    pass('CLI identity and action do not get duplicated for missing entries', await run(`
      document.querySelectorAll('[data-external-local-type]').length === 6
      && [...document.querySelectorAll('[data-external-local-type]')].every(row => row.querySelectorAll('.rc-avatar-frame').length === 1)
      && document.querySelectorAll('[data-external-local-type="opencode"] [data-external-local-unavailable]').length === 1
      && Boolean(document.querySelector('[data-external-local-type="codex"] img'))
      && Boolean(document.querySelector('[data-external-local-stop="codex"]'))
      && Boolean(document.querySelector('[data-external-local-start="claude"]'))
      && !document.querySelector('[data-external-local-start="opencode"]')
      && Boolean(document.querySelector('[data-external-remote-state="waiting"] .ui-status-pill--attention'))`));
    await checkLayout('external', '[data-external-agents-page]');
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
    pass('installed connector uses full width and unsupported entries stay disabled', await run(`(() => {
      const card = ${query('[data-connector-id]')};
      return card.clientWidth >= ${query('[data-mcp-toolbar]')}.clientWidth - 4
        && (card.textContent.match(/已停用/g) || []).length === 1
        && ${query('[data-connector-connect="fixture-disabled"]')}?.disabled;
    })()`));
    await checkLayout('mcp', '[data-mcp]');
    await click(start);
    await waitFor('cancellable attempt', () => run(query('[data-connector-cancel]') + '?.disabled === false'));
    await click('[data-connector-cancel]');
    await waitFor('return to catalog', () => run('Boolean(' + query('[data-connector-notice=cancelled]') + ')'));
    pass('cancel targets the active attempt', cancelled.catalog_id === 'github' && cancelled.attempt_id === 'attempt-1');
    await click(start);
    await waitFor('expired retry', () => run('Boolean(' + query('[data-connector-notice=timeout]') + ')'));
    pass('late success does not complete a retry', attempts === 2 && await run('!' + query('[data-connector-id=github]')));
    pass('disabled connector and connection state are separate', await run(`${query(`[data-connector-enabled]`)}?.textContent.includes('已停用') && ${query(`[data-connector-id="${connectorId}"]`)}?.textContent.includes('已连接')`));
    const toolToggle = `[data-mcp-tools-toggle="${connectorId}"]`;
    await waitFor('folded tool list with expand control', () => run(`
      document.querySelectorAll(${JSON.stringify(`[data-connector-id="${connectorId}"] [data-connector-tool]`)}).length === 8
      && Boolean(${query(toolToggle)})
      && ${query(toolToggle)}.getAttribute('aria-expanded') === 'false'
      && ${query(toolToggle)}.textContent.includes('展开全部 12 个')`));
    await click(toolToggle);
    await waitFor('expanded tool list inside the card', () => run(`
      document.querySelectorAll(${JSON.stringify(`[data-connector-id="${connectorId}"] [data-connector-tool]`)}).length === 12
      && ${query(toolToggle)}.getAttribute('aria-expanded') === 'true'
      && ${query(toolToggle)}.textContent.includes('收起')
      && ${query(`[data-connector-id="${connectorId}"] .mcp-tools`)}.classList.contains('is-expanded')`));
    await click(toolToggle);
    await waitFor('tools collapse back to preview', () => run(`
      document.querySelectorAll(${JSON.stringify(`[data-connector-id="${connectorId}"] [data-connector-tool]`)}).length === 8
      && ${query(toolToggle)}.getAttribute('aria-expanded') === 'false'`));
    pass('MCP tool list previews eight tools and expands on demand', true);
    pass('refresh is an icon-only control and disconnect keeps a separated danger action', await run(`
      (() => {
        const refresh = ${query(`[data-connector-refresh="${connectorId}"]`)};
        const remove = ${query(`[data-connector-remove="${connectorId}"]`)};
        return refresh?.getAttribute('aria-label') === '刷新工具' && !refresh.textContent.trim()
          && refresh.classList.contains('ui-icon-button')
          && remove?.classList.contains('ui-button--danger')
          && remove.classList.contains('connection-action-danger');
      })()`));
    const setSearch = value => run(`(() => {
      const field = ${query('[data-mcp-search]')};
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(field, ${JSON.stringify(value)});
      field.dispatchEvent(new Event('input', { bubbles: true }));
    })()`);
    await setSearch('synthetic-tool-12');
    await waitFor('search matches connector tool names', () => run(`Boolean(${query(`[data-connector-id="${connectorId}"]`)}) && !${query('[data-mcp-status="no-match"]')}`));
    await setSearch('no-such-mcp');
    await waitFor('search without matches shows no-match state', () => run(`Boolean(${query('[data-mcp-status="no-match"]')}) && !${query(`[data-connector-id="${connectorId}"]`)}`));
    await setSearch('');
    await waitFor('clearing search restores the card', () => run(`Boolean(${query(`[data-connector-id="${connectorId}"]`)})`));
    await click('[data-mcp-filter="enabled"]');
    await waitFor('enabled filter excludes the disabled connector', () => run(`Boolean(${query('[data-mcp-status="no-match"]')}) && !${query(`[data-connector-id="${connectorId}"]`)}`));
    await click('[data-mcp-filter="disabled"]');
    await waitFor('disabled filter keeps the connector', () => run(`Boolean(${query(`[data-connector-id="${connectorId}"]`)}) && !${query('[data-mcp-status="no-match"]')}`));
    await click('[data-mcp-filter="all"]');
    await waitFor('all filter restores the catalog', () => run(`Boolean(${query(`[data-connector-id="${connectorId}"]`)})`));
    pass('MCP search matches tool names and status filters separate enabled and disabled connectors', true);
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
    await click('[data-bot-connections-tab="mcp"]');
    await waitFor('connector card before removal', () => run(`Boolean(${query(`[data-connector-id="${connectorId}"]`)})`));
    await click(`[data-connector-id="${connectorId}"] [data-connector-remove]`);
    await waitFor('disconnect confirm dialog', () => run(`Boolean(${query('[data-connector-confirm-remove]')})`));
    await click('[data-connector-confirm-remove]');
    await waitFor('available-only page keeps search', () => run(`
      !${query(`[data-connector-id="${connectorId}"]`)}
      && Boolean(${query('[data-mcp-toolbar] [data-mcp-search]')})
      && Boolean(${query('[data-connector-entry="github"]')})
      && !${query('[data-mcp-filter="all"]')}`));
    await setSearch('github');
    await waitFor('available list filters by search', () => run(`Boolean(${query('[data-connector-entry="github"]')})`));
    await setSearch('no-such-mcp');
    await waitFor('available-only search shows no-match', () => run(`Boolean(${query('[data-mcp-status="no-match"]')}) && !${query('[data-connector-entry="github"]')}`));
    await setSearch('');
    await waitFor('clearing search restores available list', () => run(`Boolean(${query('[data-connector-entry="github"]')})`));
    pass('search stays available when no connector is installed', true);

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
