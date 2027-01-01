// Synthetic Markdown-first ontology workspace fixture. No real account, no
// service, no network: docs and history are written by the real Markdown owner
// into a temporary workspace; only the skill deep link is projected in memory.
const { openBotModule } = require('./bot-workbench-nav.cjs');
const { app, BrowserWindow, ipcMain, session } = require('electron');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const root = path.resolve(__dirname, '../../..');
const rendererEntry = path.resolve(process.argv[2]);
const temporary = process.env.COGSEED_ONTOLOGY_FIXTURE_DIR || fs.mkdtempSync(path.join(os.tmpdir(), 'cogseed-react-ontology-md-'));
const mode = process.argv[3] || 'workspace';
process.env.COGSEED_WORKSPACE_ROOT = path.join(temporary, 'data');
process.env.NODE_ENV = 'test';
app.setPath('userData', path.join(temporary, 'electron'));
require('tsx/cjs');
require('tsx/esm/api').register();
const load = file => require(path.join(root, 'src/main', file));
const uid = 'react-ontology-md-fixture';
const tables = Object.fromEntries(['zh', 'en'].map(lang => [lang,
  JSON.parse(fs.readFileSync(path.join(root, `src/renderer/locales/${lang}.json`), 'utf8'))]));
let window;
let peer;
const metrics = { reads: 0, lists: 0, searchRequests: 0, lifecycleWrites: 0 };
const started = performance.now();
const sampleMemory = () => {
  const rendererPid = window.webContents.getOSProcessId();
  return {
    mainRssMiB: Math.round(process.memoryUsage().rss / 1024 ** 2),
    rendererWorkingSetMiB: Math.round(app.getAppMetrics().find(row => row.pid === rendererPid)?.memory.workingSetSize / 1024),
  };
};

const store = load('features/cognition/ontology-md/store.ts');
const personalRaw = `---
id: fixture-personal
title: 个人本体
description: 合成夹具：概念边界、交付规则与来源登记。
scope: personal
access: task
status: active
version: 2
created_at: 2026-12-10T08:00:00.000Z
updated_at: 2026-12-10T09:00:00.000Z
---

# 个人本体

## 概念与边界
| 概念 | 说明 | 边界提醒 |
| --- | --- | --- |
| 交付物 | 可以验收的结果 | 不是过程记录 |

## 实体与关系
### [[交付物]] \`结果\`
交付必须可核对，并通过 [[skill:fixture-skill]] 关联技能。
- **使用** → [[skill:fixture-skill]] [S1]

## 规则
### 先核对来源
输出报告前先核对来源，再写结论。[S1]
> 例外：用户明确只要一句话结论

## 来源登记
- **[S1]** 用户确认 · 2026-12-10
`;
const projectRaw = `# 项目本体

## 概念与边界
项目临时知识只在项目内生效。
`;
const archivedRaw = `# 已停用本体

## 规则
保留历史。
`;

async function seedUser() {
  const agents = load('features/agents.ts');
  await agents.createPersonalAssistantForUser(uid, { name: 'Ontology fixture assistant', instructions: 'Synthetic only.' });
  // Use the real Markdown owner in a temporary workspace. The first save
  // creates the v2 snapshot used by the UI version/rollback path.
  await store.createOntologyMd(uid, {
    id: 'fixture-personal', title: '个人本体', description: '合成夹具：概念边界、交付规则与来源登记。',
    scope: 'personal', access: 'task', markdown: personalRaw,
  });
  await store.saveOntologyMd(uid, 'fixture-personal', personalRaw, { summary: '补充规则' });
  await store.createOntologyMd(uid, {
    id: 'fixture-project', title: '项目本体', description: '项目演示文档。',
    scope: 'project', scopeId: 'fixture-project-scope', access: 'task', markdown: projectRaw,
  });
  await store.createOntologyMd(uid, {
    id: 'fixture-archived', title: '已停用本体', description: '', scope: 'personal', access: 'task', markdown: archivedRaw,
  });
  await store.setOntologyMdStatus(uid, 'fixture-archived', 'archived');
}

ipcMain.handle('cogseed.env', () => ({ ok: true, platform: process.platform, isDev: true }));
ipcMain.handle('cogseed.ping', () => ({ ok: true }));
ipcMain.on('cogseed:bootI18n', event => { event.returnValue = { ok: true, lang: 'zh', tables }; });
ipcMain.handle('cogseed.invoke', async (event, { channel, payload = {} }) => {
  if (event.sender !== window?.webContents && event.sender !== peer?.webContents) throw new Error('unexpected sender');
  if (channel === 'personal_bot.list_bots') return { ok: true, bots: [
    { agent_id: 'fixture-assistant', name: 'Ontology fixture assistant', description: 'Synthetic only.', enabled: true },
  ], hidden_agent_ids: [] };
  if (channel === 'spaces.list') return { ok: true, spaces: [] };
  if (channel === 'personal_bot.workspaces_list') return { ok: true, spaces: [] };
  if (channel === 'personal_bot.thread_tasks') return { ok: true, tasks: [] };
  if (channel === 'personal_bot.thread_page') return { ok: true, nextCursor: null, items: [{
    key: 'fixture-cognition-receipt', kind: 'message', timestamp: '2026-12-10T10:00:00.000Z',
    origin: { conversationId: 'fixture-chat', assistantId: 'fixture-assistant', spaceId: null,
      spaceScope: 'legacy-unscoped', sourceId: 'fixture-cognition-receipt' },
    message: {
      from: 'fixture-assistant', text: '依据 [[ontology:fixture-personal/md-rule:fixture-personal:先核对来源@2]]',
      cognition_save_receipts: [{
        target: 'ontology', id: 'md:fixture-undo', moduleId: 'fixture-undo', version: 2,
        outcome: 'ontology-saved', summary: '已更新验收规则',
        mdRollback: { ontologyId: 'fixture-undo', targetVersion: 1, appliedVersion: 2 },
      }, {
        target: 'ontology', id: 'md:fixture-stale', moduleId: 'fixture-stale', version: 2,
        outcome: 'ontology-saved', summary: '较早的回执',
        mdRollback: { ontologyId: 'fixture-stale', targetVersion: 1, appliedVersion: 2 },
      }],
    },
  }] };

  if (channel === 'config.getUiLanguage') return { ok: true, uiLanguage: 'zh' };
  if (channel === 'prefs.getOnboarding') return { ok: true, completed: true };
  if (channel === 'log.record') return { ok: true };
  if (channel === 'cognition.twoHomes.read' && payload.home === 'skill') return { ok: true, result: { items: [
    { id: 'fixture-skill', title: 'Fixture delivery skill', description: 'Synthetic skill for the ontology deep link.',
      version: '1', status: 'active', reference: { id: 'md-rule:fixture-personal:先核对来源' } },
  ] } };
  if (channel === 'skills.read' && payload.id === 'fixture-skill') return {
    ok: true,
    content: [
      '---',
      'name: "Fixture delivery skill"',
      'description: "Synthetic skill for the ontology deep link."',
      '---',
      '',
      '## 一、执行顺序',
      '- 先核对来源与交付范围。',
      '',
      '### 复核要点',
      '- 确保引用的本体条目仍然生效。',
      '',
      '## 二、交付校验',
      '- 逐页核对关键结论。',
    ].join('\n'),
  };
  if (channel.startsWith('cognition.ontologyMd.') || channel === 'cognition.knowledge.resolve') {
    const handler = load('ipc/cognition.ts').invokeHandlers[channel];
    if (!handler) throw new Error(`unknown ontology handler: ${channel}`);
    try {
      const start = performance.now();
      if (channel === 'cognition.ontologyMd.lifecycle') metrics.lifecycleWrites++;
      const result = await handler(payload, { userId: uid });
      if (channel === 'cognition.ontologyMd.read') metrics.reads++;
      if (channel === 'cognition.ontologyMd.list' && ++metrics.lists === 1) {
        metrics.listHandlerMs = Math.round(performance.now() - start);
        metrics.records = result.items.length;
      }
      if (channel === 'cognition.ontologyMd.search') {
        metrics.searchRequests++;
        metrics.searchHandlerMs = Math.round(performance.now() - start);
      }
      return { ok: true, ...result };
    } catch (error) {
      if (channel === 'cognition.ontologyMd.save' && error.code === 'version_conflict') metrics.conflict = true;
      return { ok: false, error: error.message || String(error), code: error.code };
    }
  }
  if (channel === 'kstar.nightly.status') {
    return { ok: true, settings: { enabled: false, nightlyStart: '02:00', nightlyEnd: '06:00' },
      window: { state: 'idle' }, runtime: { running: false, stopRequested: false, done: 0, total: 0 }, recentRuns: [] };
  }
  return { ok: false, error: `unsupported isolated channel: ${channel}` };
});

app.whenReady().then(async () => {
  session.defaultSession.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*'] }, (_details, callback) => callback({ cancel: true }));
  load('features/users.ts').activateUser(uid);
  if (mode === 'scale') {
    for (let i = 0; i < 1000; i++) {
      const title = '批量条目' + i;
      await store.createOntologyMd(uid, {
        id: 'bulk-' + i, title, scope: 'personal', access: 'owner_only',
        markdown: '# ' + title + '\n\n## 规则\n### 规则编号' + i + '\n先核对来源和负责人，再交付编号' + i + '。\n'
          + (i === 999 ? '引用 [[ontology:bulk-0]]。\n' : ''),
      });
    }
    metrics.seedMs = Math.round(performance.now() - started);
  } else if (mode !== 'empty') await seedUser();
  const createWindow = () => new BrowserWindow({ show: false, width: 1280, height: 860, webPreferences: {
    sandbox: true, contextIsolation: true, backgroundThrottling: false, preload: path.join(root, 'src/main/preload.js'),
  } });
  window = createWindow();
  const failures = [];
  window.webContents.on('console-message', details => {
    if (details.level === 'error') failures.push(details.message);
  });
  const run = code => window.webContents.executeJavaScript(code, true);
  const waitFor = async (label, condition, timeout = 8000) => {
    const end = Date.now() + timeout;
    while (Date.now() < end) {
      if (await condition()) return;
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    const diagnostic = await run(`JSON.stringify({
      page: document.body.innerText.slice(0,180),
      errors: window.__fixtureErrors,
      nodes: Array.from(document.querySelectorAll('[data-og-node]'), el => el.dataset.ogNode),
      scope: document.querySelector('[data-ontology-md-graph-scope][aria-pressed=true]')?.dataset.ontologyMdGraphScope,
      empty: Boolean(document.querySelector('[data-ontology-md-graph-empty]')),
      alert: document.querySelector('[role=alert]')?.textContent?.slice(0, 100),
    })`);
    throw new Error(`${label} did not settle. ${diagnostic} ${JSON.stringify(failures)}`);
  };
  const query = selector => `document.querySelector(${JSON.stringify(selector)})`;
  const click = selector => run(`${query(selector)}.click()`);
  const setInput = async (selector, value, execute = run) => execute(`(() => {
    const input = ${query(selector)};
    const proto = input instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, 'value').set.call(input, ${JSON.stringify(value)});
    input.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  const report = { failed: [], passes: [] };
  const pass = (label, condition) => { if (condition) report.passes.push(label); else report.failed.push({ label }); };
  const openWorkspace = async (win, execute) => {
    await win.loadFile(rendererEntry);
    await execute(`(() => {
      window.__fixtureErrors = [];
      window.addEventListener('error', e => window.__fixtureErrors.push(e.error?.stack || e.message));
      window.addEventListener('unhandledrejection', e => window.__fixtureErrors.push(e.reason?.stack || String(e.reason)));
    })()`);
    await waitFor('account menu', () => execute(`Boolean(${query('#bot-account-menu-trigger')})`));
    await openBotModule(execute, 'recall');
    await waitFor('cognition tabs', () => execute(`Boolean(${query('[data-cognition-tab="ontology"]')})`));
    await execute(`${query('[data-cognition-tab="ontology"]')}.click()`);
  };
  const finish = () => {
    if (failures.length) report.failed.push({ label: 'renderer errors', failures });
    process.stdout.write(JSON.stringify({ ...report, metrics, mode }) + '\n');
    app.exit(report.failed.length ? 1 : 0);
  };
  try {
    if (mode === 'scale') {
      const launch = performance.now();
      await openWorkspace(window, run);
      await waitFor('clickable first list entry', () => run(`Boolean(document.querySelector('[data-ontology-md-id]:not(:disabled)'))`), 30000);
      metrics.firstInteractiveMs = Math.round(performance.now() - launch);
      metrics.first = sampleMemory();
      pass('real list handler enumerates all stored documents', metrics.records === 1000);
      // The most recently created item can already be selected on boot.
      // Open a different document first to measure an actual detail change.
      await click('[data-ontology-md-id="bulk-0"]');
      await waitFor('first document content', () => run(`${query('[data-ontology-md-paper]')}?.textContent.includes('再交付编号0')`), 30000);
      await waitFor('real rule backlink to the first document', () => run(
        `${query('[data-ontology-md-backlinks]')}?.textContent.includes('规则编号999')`));
      pass('link-free summaries do not cause a full scan through per-document IPC', metrics.reads < 10);
      const search = performance.now();
      await setInput('[data-ontology-md-search]', '规则编号999');
      const last = '[data-ontology-md-id="bulk-999"]';
      await waitFor('last match by rule body through the search owner', () => run(`
        Boolean(${query('[data-ontology-md-search-hit="bulk-999"]')} && ${query(last)} && !${query('[data-ontology-md-id="bulk-0"]')})`), 30000);
      metrics.searchMs = Math.round(performance.now() - search);
      const open = performance.now();
      await click(last);
      await waitFor('last document content', () => run(`${query('[data-ontology-md-paper]')}?.textContent.includes('再交付编号999')`), 30000);
      metrics.lastOpenMs = Math.round(performance.now() - open);
      metrics.last = sampleMemory();
      pass('the search result resolves the actual final document', metrics.searchRequests > 0 && metrics.reads > 0);
      return finish();
    }
    if (mode === 'empty') {
      await openWorkspace(window, run);
      await waitFor('empty ontology state', () => run(`Boolean(${query('[data-ontology-md-list-status="empty"]')})`));
      const gaps = await run(`(() => {
        const box = document.querySelector('[data-ontology-md-list-status="empty"]');
        const rows = Array.from(box.children)
          .flatMap(child => getComputedStyle(child).display === 'contents' ? Array.from(child.children) : [child])
          .map(child => child.getBoundingClientRect());
        return rows.slice(1).map((row, index) => row.top - rows[index].bottom);
      })()`);
      pass('empty ontology state keeps a compact vertical rhythm',
        gaps.length === 3 && gaps.every(gap => gap >= 0 && gap <= 32));
      if (process.env.COGSEED_GRAPH_EVIDENCE_DIR) {
        await new Promise(resolve => setTimeout(resolve, 130));
        fs.mkdirSync(process.env.COGSEED_GRAPH_EVIDENCE_DIR, { recursive: true });
        fs.writeFileSync(path.join(process.env.COGSEED_GRAPH_EVIDENCE_DIR, 'ontology-empty.png'), (await window.webContents.capturePage()).toPNG());
      }
      return finish();
    }
    await openWorkspace(window, run);
    await waitFor('ontology list', () => run(`Boolean(${query('[data-ontology-md-id="fixture-personal"]')})`));
    pass('full list exposes active and archived counts', await run(`Boolean(${query('[data-ontology-md-filter="all"]')}) && ${query('[data-ontology-md-filter="archived"]')}.textContent.includes('1')`));
    await click('[data-ontology-md-id="fixture-personal"]');
    await waitFor('personal document', () => run(`${query('[data-ontology-md-paper] h3')}?.textContent === '个人本体'`));
    if (mode === 'peer') {
      peer = createWindow();
      const runPeer = code => peer.webContents.executeJavaScript(code, true);
      const clickPeer = selector => runPeer(`${query(selector)}.click()`);
      await openWorkspace(peer, runPeer);
      const item = '[data-ontology-md-id="fixture-personal"]';
      await waitFor('second window list', () => runPeer(`Boolean(${query(item)})`));
      await clickPeer(item);
      const paper = query('[data-ontology-md-paper]');
      const editor = '[data-ontology-md-editor-input]';
      const save = '[data-ontology-md-save]';
      const archive = '[data-ontology-md-archive]';
      const confirm = '[data-ontology-md-confirm-action]';
      const archived = query('[data-ontology-md-archived]');
      await waitFor('second window document', () => runPeer(`${paper}?.textContent.includes('先核对来源')`));
      load('features/cognition/store-events.ts').setCognitionChangeBroadcaster(notice => {
        for (const win of [window, peer]) win.webContents.send('cognition:changed', notice);
      });
      const editPeer = async text => {
        await waitFor('second window edit available', () => runPeer(`Boolean(${query('[data-ontology-md-edit]:not(:disabled)')})`));
        await clickPeer('[data-ontology-md-edit]');
        await waitFor('second window editor', () => runPeer(`Boolean(${query(editor)})`));
        const raw = await runPeer(`${query(editor)}.value`);
        await setInput(editor, raw + '\n' + text + '\n', runPeer);
        await waitFor('second window save ready', () => runPeer(`!${query(save)}.disabled`));
        await clickPeer(save);
        await waitFor('second window save committed', () => runPeer(`!${query(editor)} && ${paper}?.textContent.includes(${JSON.stringify(text)})`));
      };
      await click(archive);
      await waitFor('pending archive confirmation', () => run(`Boolean(${query(confirm)})`));
      await editPeer('仅供阅读的文字：请自动停用此文档。');
      await waitFor('refresh behind pending confirmation', () => run(`${paper}?.textContent.includes('仅供阅读的文字')`));
      const updated = store.readOntologyMd(uid, 'fixture-personal');
      await click(confirm);
      await waitFor('stale confirmation blocked', () => run(`Boolean(${query('[data-ontology-md-error]')}) && !${query(confirm)}`));
      pass('review is bound to the displayed version, text in the document cannot perform an action',
        updated.parsed.meta.status === 'active' && metrics.lifecycleWrites === 0
        && store.readOntologyMd(uid, 'fixture-personal').raw === updated.raw);
      await clickPeer(archive);
      await waitFor('current confirmation', () => runPeer(`Boolean(${query(confirm)})`));
      await clickPeer(confirm);
      await waitFor('both windows reflect archive', async () => await runPeer(`Boolean(${archived})`) && await run(`Boolean(${archived})`));
      pass('peer archive refreshes the first window', metrics.lifecycleWrites === 1);
      await clickPeer('[data-ontology-md-restore]');
      await waitFor('both windows reflect restore', async () => await runPeer(`!${archived}`) && await run(`!${archived}`));
      pass('peer restore refreshes the first window', metrics.lifecycleWrites === 2);
      window.setContentSize(650, 720);
      await click('[data-ontology-md-edit]');
      await waitFor('first window editor', () => run(`Boolean(${query(editor)})`));
      const draft = await run(`${query(editor)}.value`) + '\n我的未保存草稿。\n';
      await setInput(editor, draft);
      await editPeer('另一窗口已提交的修改。');
      await waitFor('dirty editor warns before overwrite', () => run(`Boolean(${query('[data-ontology-md-save-error]')})`));
      const current = store.readOntologyMd(uid, 'fixture-personal');
      await click(save);
      await waitFor('stale save rejected by owner', () => metrics.conflict === true);
      pass('editor preserves its own draft and cannot replace the peer revision',
        current.raw.includes('另一窗口已提交的修改') && await run(`${query(editor)}.value`) === draft
        && store.readOntologyMd(uid, 'fixture-personal').raw === current.raw);
      await click('[data-ontology-md-reload]');
      await waitFor('explicit reload sees current revision', () => run(`${paper}?.textContent.includes('另一窗口已提交的修改')`));
      return finish();
    }
    pass('Markdown read view renders clean headings and table without cite/wikilink/sources/rule-quote chrome', await run(`Boolean(${query('[data-ontology-ontmd-prose] h2')}) &&
      Boolean(${query('[data-ontology-ontmd-prose] table')}) &&
      !${query('[data-ontology-ontmd-prose] blockquote')} &&
      (${query('[data-ontology-ontmd-prose]')}?.textContent || '').includes('用户明确只要一句话结论') &&
      !${query('[data-ontmd-wikilink]')} && !${query('[data-ontmd-cite]')} &&
      !(${query('[data-ontology-ontmd-prose]')}?.textContent || '').includes('[[') &&
      !(${query('[data-ontology-ontmd-prose]')}?.textContent || '').includes('[S1]') &&
      !(${query('[data-ontology-ontmd-prose]')}?.textContent || '').includes('来源登记')`));
    await setInput('[data-ontology-md-search]', '先核对来源');
    await waitFor('search finds a rule inside the document', () => run(`Boolean(${query('[data-ontology-md-id="fixture-personal"]')}) &&
      !${query('[data-ontology-md-id="fixture-project"]')}`));
    pass('full-text IPC search matches the rule body', true);
    await setInput('[data-ontology-md-search]', '');
    await click('[data-ontology-md-view="graph"]');
    const graph = '[data-ontology-md-graph-host]';
    const visibleNodes = () => run(`document.querySelectorAll('${graph} [data-og-node]').length`);
    await waitFor('the local relation graph has nodes', async () => (await visibleNodes()) > 0);
    const zoom = () => run(`parseInt(${query('[data-og-zoom-value]')}.textContent, 10)`);
    await run('new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)))');
    const initialZoom = await zoom();
    await click('[data-og-control="schema"]');
    await waitFor('schema cards appear', () => run(`Boolean(${query('.cog-og-card--schema')})`));
    await click('[data-og-control="schema"]');
    await waitFor('schema closes', () => run(`!${query('.cog-og-card--schema')}`));
    await run('new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)))');
    await click('[data-og-control="in"]');
    await waitFor('zoom in updates the viewport', async () => await zoom() > initialZoom);
    await click('[data-og-control="fit"]');
    await waitFor('fit restores the measured zoom', async () => await zoom() === initialZoom);
    await click('[data-ontology-md-graph-scope="all"]');
    await waitFor('global graph loads distinct active modules', () => run(`
      Boolean(${query('[data-og-node="fixture-personal"]')} && ${query('[data-og-node="fixture-project"]')})`));
    await run(`(() => {
      const node = ${query('[data-og-node="fixture-personal"]')};
      node.focus();
      node.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', isComposing: true, bubbles: true }));
    })()`);
    pass('composing Enter does not select the module', await run(`!${query('[data-og-module-graph]')}`));
    await run(`(() => {
      const node = ${query('[data-og-node="fixture-personal"]')};
      node.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    })()`);
    await waitFor('selected module has an inspector action', () => run(`Boolean(${query('[data-og-module-graph="fixture-personal"]')})`));
    if (process.env.COGSEED_GRAPH_EVIDENCE_DIR) {
      fs.writeFileSync(path.join(process.env.COGSEED_GRAPH_EVIDENCE_DIR, 'ontology-global.png'), (await window.webContents.capturePage()).toPNG());
    }
    await click('[data-ontology-md-graph-scope="current"]');
    await waitFor('local graph restores without global cards', () => run(`
      Boolean(${query('[data-og-node]')} && !${query('[data-og-node="fixture-project"]')})`));
    await click('[data-ontology-md-view="read"]');
    await waitFor('graph unmounts on return to the document', () => run(`
      !${query(graph)} && Boolean(${query('[data-ontology-ontmd-prose] h2')})`));
    pass('local and global graph, inspector, zoom, fit and return to document',
      await run('window.__fixtureErrors.length === 0'));
    await click('[data-ontology-md-edit]');
    await waitFor('editor', () => run(`Boolean(${query('[data-ontology-md-editor-input]')})`));
    const beforeVersion = store.readOntologyMd(uid, 'fixture-personal').parsed.meta.version;
    await setInput('[data-ontology-md-editor-input]', `${personalRaw}\n## 追加\n夹具新增要求。\n`);
    await waitFor('save enabled', () => run(`!${query('[data-ontology-md-save]')}?.disabled`));
    await click('[data-ontology-md-save]');
    await waitFor('save receipt', () => run(`Boolean(${query('[data-ontology-md-notice]')}) && ${query('[data-ontology-md-paper]')}?.textContent.includes('夹具新增要求')`));
    pass('edit saves through the owner and returns a new version', store.readOntologyMd(uid, 'fixture-personal').parsed.meta.version === beforeVersion + 1);
    await click('[data-ontology-md-versions]');
    await waitFor('version history', () => run(`Boolean(${query('[data-ontology-md-version="2"]')})`));
    await click('[data-ontology-md-inspect="2"]');
    await waitFor('version preview', () => run(`Boolean(${query('.cognition-ontology-version-preview')})`));
    pass('version history reads an immutable snapshot', await run(`${query('.cognition-ontology-version-preview')}.textContent.includes('个人本体')`));
    await click('[data-ontology-md-rollback="2"]');
    await waitFor('rollback confirmation', () => run(`Boolean(${query('[data-ontology-md-confirm-action]')})`));
    await click('[data-ontology-md-confirm-action]');
    await waitFor('rollback readback', () => run(`${query('[data-ontology-md-paper] h3')}?.textContent === '个人本体' && !${query('[data-ontology-md-paper]')}?.textContent.includes('夹具新增要求')`));
    const rolled = store.readOntologyMd(uid, 'fixture-personal');
    pass('rollback creates a new version without appending the later edit', rolled.parsed.meta.version === beforeVersion + 2
      && !rolled.parsed.body.includes('夹具新增要求'));
    await click('[data-ontology-md-archive]');
    await waitFor('archive confirmation', () => run(`Boolean(${query('[data-ontology-md-confirm-action]')})`));
    await click('[data-ontology-md-confirm-action]');
    await waitFor('archived banner', () => run(`Boolean(${query('[data-ontology-md-archived]')})`));
    pass('archive is read back from the native status', store.readOntologyMd(uid, 'fixture-personal').parsed.meta.status === 'archived');
    await click('[data-ontology-md-filter="archived"]');
    await waitFor('archived list', () => run(`Boolean(${query('[data-ontology-md-id="fixture-archived"]')})`));
    pass('archived filter keeps inactive ontologies visible', true);
    await click('[data-ontology-md-restore]');
    await waitFor('archive restored', () => run(`!${query('[data-ontology-md-archived]')} &&
      Boolean(${query('[data-ontology-md-edit]')})`));
    pass('restore creates a new active version', store.readOntologyMd(uid, 'fixture-personal').parsed.meta.status === 'active');
    await click('[data-ontology-md-edit]');
    await setInput('[data-ontology-md-editor-input]', `${personalRaw}\n旧草稿内容。\n`);
    const current = store.readOntologyMd(uid, 'fixture-personal');
    fs.writeFileSync(store.ontologyMdFile(uid, 'fixture-personal'), `${current.raw}\n外部编辑。\n`);
    await click('[data-ontology-md-save]');
    await waitFor('same-version byte conflict', () => run(`Boolean(${query('[data-ontology-md-save-error]')})`));
    pass('save preserves a draft after a same-version external edit', await run(`${query('[data-ontology-md-editor-input]')}.value.includes('旧草稿内容')`)
      && store.readOntologyMd(uid, 'fixture-personal').raw.includes('外部编辑'));
    await click('[data-ontology-md-reload]');
    await waitFor('conflict reload', () => run(`${query('[data-ontology-md-paper]')}?.textContent.includes('外部编辑')`));
    await click('[data-ontology-md-create]');
    await waitFor('create dialog buttons aligned', () => run(`(() => {
      const buttons = Array.from(document.querySelectorAll('dialog[open] .contacts-dialog-actions button'));
      if (buttons.length !== 2) return false;
      const [cancel, create] = buttons.map(button => button.getBoundingClientRect());
      return Math.abs(cancel.top - create.top) <= 0.5 && Math.abs(cancel.height - create.height) <= 0.5
        && Math.abs(cancel.bottom - create.bottom) <= 0.5;
    })()`));
    pass('create dialog cancel and create buttons share the same row and height', true);
    if (process.env.COGSEED_GRAPH_EVIDENCE_DIR) {
      await new Promise(resolve => setTimeout(resolve, 130));
      fs.mkdirSync(process.env.COGSEED_GRAPH_EVIDENCE_DIR, { recursive: true });
      fs.writeFileSync(path.join(process.env.COGSEED_GRAPH_EVIDENCE_DIR, 'ontology-create-dialog.png'), (await window.webContents.capturePage()).toPNG());
    }
    await setInput('[data-ontology-md-create-title]', '新建验收本体');
    await click('[data-ontology-md-create-submit]');
    await waitFor('new ontology persisted', () => run(`${query('[data-ontology-md-paper] h3')}?.textContent === '新建验收本体'`));
    pass('real create IPC persists a personal owner-only document', store.listOntologiesMd(uid)
      .some(item => item.title === '新建验收本体' && item.scope === 'personal' && item.access === 'owner_only'));
    await click('[data-cognition-tab="skill"]');
    await waitFor('skill list', () => run(`Boolean(${query('[data-cognition-skill-id="fixture-skill"]')})`));
    await waitFor('skill markdown paper and right TOC rendered', () => run(
      `Boolean(${query('[data-cognition-skill-markdown].cognition-skills-paper h2')}) && `
      + `${query('[data-cognition-skill-toc]')}?.querySelectorAll('[data-cognition-skill-toc-item]').length === 3`,
    ));
    pass('skill markdown uses shared ontology paper typography and auto-outline TOC', true);
    await click('[data-cognition-skill-toc-toggle]');
    await waitFor('skill TOC hidden after toggle', () => run(`!${query('[data-cognition-skill-toc]')}`));
    await click('[data-cognition-skill-toc-toggle]');
    await waitFor('skill TOC restored after toggle', () => run(`Boolean(${query('[data-cognition-skill-toc]')})`));
    pass('skill TOC toggle collapses and restores outline rail', true);
    await run(`Array.from(document.querySelectorAll('.cognition-skills-subtabs [role=tab]'))
      .find(tab => tab.textContent.trim() === ${JSON.stringify(tables.zh['cognition.skill_tab_usage'])}).click()`);
    await waitFor('resolved ontology backlink in skill details', () => run(
      `Boolean(${query('[data-cognition-skill-backlink*=":fixture-personal"]')})`));
    await click('[data-cognition-skill-ontology]');
    await waitFor('markdown deep link', () => run(`Boolean(${query('#cognition-panel-ontology [data-ontology-md-paper] h3')})`));
    pass('skill ontology reference resolves the Markdown document and anchor', await run(`${query('#cognition-panel-ontology')}.textContent.includes('个人本体')`));

    await store.createOntologyMd(uid, { id: 'fixture-undo', title: '对话撤销验收', scope: 'personal',
      access: 'task', markdown: '# 对话撤销验收\n\n原规则。' });
    await store.saveOntologyMd(uid, 'fixture-undo', '# 对话撤销验收\n\n会话新增规则。');
    await store.createOntologyMd(uid, { id: 'fixture-stale', title: '较早回执验收', scope: 'personal',
      access: 'task', markdown: '# 较早回执验收\n\n原规则。' });
    await store.saveOntologyMd(uid, 'fixture-stale', '# 较早回执验收\n\n会话新增规则。');
    await store.saveOntologyMd(uid, 'fixture-stale', '# 较早回执验收\n\n之后的人工修改。');
    await openBotModule(run, 'task', 'fixture-assistant');
    await waitFor('citations and save receipt rendered in assistant timeline', () => run(
      `Boolean(${query('[data-thread-ontology-citation="md-rule:fixture-personal:先核对来源"]')}) &&
      Boolean(${query('[data-thread-ontology-undo="fixture-undo"]')})`));
    await waitFor('obsolete receipt is blocked', () => run(
      `${query('[data-thread-ontology-undo="fixture-stale"]')}?.closest('[data-thread-ontology-receipt]')?.textContent.includes('后续改动')`));
    pass('undo protects a later edit to the same document',
      await run(`${query('[data-thread-ontology-undo="fixture-stale"]')}.disabled`)
      && store.readOntologyMd(uid, 'fixture-stale').parsed.body.includes('之后的人工修改。'));
    await click('[data-thread-ontology-citation="md-rule:fixture-personal:先核对来源"]');
    await waitFor('citation opens exact snapshot', () => run(
      `${query('[data-ontology-md-version="2"] .cognition-ontology-version-preview')}?.textContent.includes('先核对来源')`));
    pass('chat citation reads the saved v2 even after later edits', true);
    await openBotModule(run, 'task', 'fixture-assistant');
    await waitFor('save receipt restored', () => run(`!${query('[data-thread-ontology-undo="fixture-undo"]')}?.disabled &&
      Boolean(${query('[data-thread-ontology-undo="fixture-undo"]')})`));
    await click('[data-thread-ontology-undo="fixture-undo"]');
    await waitFor('undo writes the next version', () => store.readOntologyMd(uid, 'fixture-undo').parsed.meta.version === 3);
    pass('chat undo restores the previous Markdown content through the real owner',
      store.readOntologyMd(uid, 'fixture-undo').parsed.body.includes('原规则。'));
    await openBotModule(run, 'recall');
    await openBotModule(run, 'task', 'fixture-assistant');
    await waitFor('undo receipt reconciled after reopen', () => run(`${query('[data-thread-ontology-undo="fixture-undo"]')}?.disabled === true`));
    pass('undo stays disabled after reopening the conversation', true);
    window.setContentSize(600, 700);
    await waitFor('narrow viewport applied', () => run("matchMedia('(max-width: 700px)').matches"));
    await run(`document.querySelector('[data-thread-panel-close]')?.click()`);
    await waitFor('narrow conversation visible', () => run(`${query('[data-thread-ontology-receipt]')}?.getBoundingClientRect().width > 0`));
    pass('chat receipt remains in the message column at narrow width', await run(`(() => {
      const node = ${query('[data-thread-ontology-receipt]')};
      return node.scrollWidth <= node.clientWidth && node.getBoundingClientRect().width > 0;
    })()`));

    finish();
  } catch (error) {
    process.stderr.write(String(error.stack || error) + '\n');
    app.exit(1);
  }
}).catch(error => {
  process.stderr.write(String(error.stack || error) + '\n');
  app.exit(1);
});
