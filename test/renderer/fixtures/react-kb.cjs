const { openBotModule } = require('./bot-workbench-nav.cjs');
// Isolated React desktop KB personal-library page. Real contexts/kb owner;
// only the filesystem and vector snapshots are local synthetic data.
const { app, BrowserWindow, ipcMain, protocol, session } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const root = path.resolve(__dirname, '../../..');
const rendererEntry = path.resolve(process.argv[2]);
const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'cogseed-react-kb-'));
process.env.COGSEED_WORKSPACE_ROOT = path.join(temporary, 'data');
process.env.NODE_ENV = 'test';
app.setPath('userData', path.join(temporary, 'electron'));
require('tsx/cjs');
require('tsx/esm/api').register();
const load = file => require(path.join(root, 'src/main', file));
protocol.registerSchemesAsPrivileged([{
  scheme: 'kb-file', privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true },
}]);
const uid = 'react-kb-fixture';
const sharedScopes = [];
const meetingPath = '产品调研/访谈记录/会议纪要.md';
const meetingPassage = ('访谈确认的预算为 450 元。' + '补充材料'.repeat(150)).slice(0, 600);
const meetingText = '# 会议纪要\n\n' + meetingPassage.replace('为 ', '为\r\n\r\n\r\n') + '结尾。';
const meetingFile = () => path.join(load('paths.ts').userContextsDir(uid), meetingPath);
let bot;
const attachments = [];
const tables = Object.fromEntries(['zh', 'en'].map(lang => [lang,
  JSON.parse(fs.readFileSync(path.join(root, `src/renderer/locales/${lang}.json`), 'utf8'))]));
const calls = { tree: 0, status: 0, open: [], streams: 0, canceled: 0, forbidden: [] };
let treeFailOnce = true;
let statusFailOnce = true;
const d2Calls = { mkdir: [], rename: [], delete: [], imports: 0, folders: 0, overrides: 0 };
let importFileSequence = 0;
async function importFixtureFile(target, file) {
  const source = path.join(temporary, 'picked-library', String(++importFileSequence), path.basename(file.name));
  fs.mkdirSync(path.dirname(source), { recursive: true });
  fs.writeFileSync(source, file.content || file.name);
  return load('features/contexts.ts').importContextFileFromPath(target, source);
}
const importQueue = [];
const folderQueue = [];
let importFailure = false;
let importCancel = false;
let window;
let kbStreamSender = null;
let kbStreamRequest = null;
let kbStreamListener = null;
let holdPreview = false;
let releasePreview;
let importedSpacePath;
let holdSpacePreview;
let releaseSpacePreview;
async function seed() {
  const paths = load('paths.ts');
  const contexts = load('features/contexts.ts');
  const dir = paths.userContextsDir(uid);
  fs.mkdirSync(path.join(dir, 'notes'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'empty'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'notes', 'alpha.md'), '# Alpha\n\nSynthetic personal library source.\n');
  fs.writeFileSync(path.join(dir, 'notes', 'same.md'), '# Same name\n\nSecond synthetic file.\n');
  fs.writeFileSync(path.join(dir, 'beta.txt'), 'Beta synthetic file.\n');
  fs.writeFileSync(path.join(dir, '示例图.png'), Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLttAAAAABJRU5ErkJggg==', 'base64'));
  bot = await load('features/agents.ts').createPersonalAssistantForUser(uid, {
    name: '研究助手', instructions: 'Read the selected library document.',
  });
  for (const label of ['A', 'B']) {
    const result = await load('features/spaces.ts').createSpace(uid, { extra_agents: [bot.agent_id], name: `${label === 'A' ? '产品设计' : '客户体验'} · 跨部门项目协作与资料共享工作空间` });
    if (!result.ok) throw new Error('Cannot create the isolated space');
    const spaceId = result.space.space_id;
    sharedScopes.push(spaceId);
    const library = paths.spaceFilesDir(uid, spaceId);
    fs.mkdirSync(path.join(library, 'notes'), { recursive: true });
    fs.writeFileSync(path.join(library, 'notes', 'alpha.md'), `# Shared source ${spaceId}\n`);
  }
  const kb = load('features/kb_vector.ts');
  const now = Date.now();
  const chunk = (title, content) => ({ title, content, embedding: Array(512).fill(0) });
  await kb.upsertFile(uid, { relPath: 'notes/alpha.md', kind: 'text', bytes: 44, mtime: now, sha1: 'a'.repeat(40), chunks: [chunk('Alpha', 'Synthetic personal library source.')] });
  await kb.setFileStatus(uid, 'notes/alpha.md', 'ready', { kind: 'text', bytes: 44, mtime: now, sha1: 'a'.repeat(40) });
  await kb.upsertFile(uid, { relPath: 'notes/same.md', kind: 'text', bytes: 36, mtime: now, sha1: 'b'.repeat(40), chunks: [chunk('Same', 'Second synthetic file.')] });
  await kb.setFileStatus(uid, 'notes/same.md', 'processing', { kind: 'text', bytes: 36, mtime: now, sha1: 'b'.repeat(40) });
  await kb.setFileStatus(uid, 'beta.txt', 'failed', { kind: 'text', bytes: 22, mtime: now, sha1: 'c'.repeat(40), error: 'synthetic index failure' });
  fs.mkdirSync(path.join(dir, 'external', '同步资料'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'external', '同步资料', '索引.md'), 'Synced');
  const materials = '产品调研';
  fs.mkdirSync(path.join(dir, materials, '访谈记录'), { recursive: true });
  contexts.setContextLibMeta(uid, materials, { description: '用户访谈、需求分析和产品设计资料' });
  for (const file of ['调研提纲.md', '需求分析.docx', '体验报告 #1.pdf', '问卷结果.xlsx', '访谈记录/会议纪要.md']) {
    const relPath = materials + '/' + file;
    const content = relPath === meetingPath ? meetingText : '# ' + file;
    fs.writeFileSync(path.join(dir, relPath), content);
    const meta = { kind: 'text', bytes: content.length, mtime: now, sha1: file };
    await kb.upsertFile(uid, { ...meta, relPath, chunks: [chunk(file, content)] });
    await kb.setFileStatus(uid, relPath, 'ready', meta);
  }
  const fixtureLibrary = path.join(dir, '学习资料');
  fs.mkdirSync(fixtureLibrary);
  for (const label of ['First', 'Second', 'Excluded']) {
    const relPath = `学习资料/${label}.md`;
    const content = `# ${label}\n\n${label} fixture evidence for the mind map.`;
    fs.writeFileSync(path.join(dir, relPath), content);
    const meta = { kind: 'text', bytes: content.length, mtime: now, sha1: label };
    await kb.upsertFile(uid, { ...meta, relPath, chunks: [chunk(label, content)] });
    await kb.setFileStatus(uid, relPath, 'ready', meta);
  }
  const graphPath = paths.userMathGraphDbPath(uid);
  fs.mkdirSync(path.dirname(graphPath), { recursive: true });
  const graph = new (load('features/kb_agent/graph/math-graph-store.ts').SqliteMathGraphStore)(graphPath);
  try {
    const userId = uid;
    const domain = 'math-calculus';
    const date = new Date().toISOString();
    await graph.upsertNodes({ userId, domain, items: [
      { nodeId: 'good', name: 'Fixture theorem', domainKind: 'theorem', nodeType: 'theorem', statement: 'A verified fixture theorem' },
      { nodeId: 'bad', name: 'Fixture mistaken theorem', domainKind: 'theorem', nodeType: 'theorem', statement: 'A rejected fixture theorem' },
      { nodeId: 'merge', name: 'Fixture theorem alias', domainKind: 'concept', nodeType: 'concept', statement: 'Duplicate term' },
    ].map(row => ({ ...row, normalizedName: row.name, userId, domain, source: 'manual', status: 'candidate',
      aliases: [], confidence: 0.8, sourceChunkIds: [], evidenceRefs: [], createdAt: date, updatedAt: date })) });
  } finally { graph.close(); }
  await load('features/cognition/ontology-md/store.ts').createOntologyMd(uid, {
    id: 'fixture-math', title: 'Fixture math ontology', access: 'owner_only',
  });
  return contexts;
}
ipcMain.handle('cogseed.env', () => ({ ok: true, platform: process.platform, isDev: true }));
ipcMain.handle('cogseed.ping', () => ({ ok: true }));
ipcMain.on('cogseed:bootI18n', event => { event.returnValue = { ok: true, lang: 'zh', tables }; });
ipcMain.on('cogseed.streamStart', (event, request) => {
  calls.streams += 1;
  const owner = load('features/users.ts').getActiveUserId();
  const channel = `stream:${request.requestId}`;
  if (request.channel === 'kbqa.askStream') {
    if (request.payload.dir) {
      calls.question = request.payload;
      const file = request.payload.space_id ? 'notes/alpha.md' : meetingPath;
      const spaceId = request.payload.space_id;
      const meta = fs.statSync(spaceId ? path.join(load('paths.ts').spaceFilesDir(uid, spaceId), file) : meetingFile());
      const ref = { source: 'library', scope: spaceId ? 'space' : 'global', ...(spaceId ? { spaceId } : {}), path: file, chunkIdx: 0, score: 0.02,
        snippet: spaceId ? 'Shared source ' + spaceId : meetingPassage + '…',
        version: { bytes: meta.size, mtime: meta.mtimeMs / 1000 } };
      if (request.payload.question === '无版本') delete ref.version;
      if (request.payload.question === '重复段落') ref.snippet = 'A\n\nB';
      const anchor = file + '#chunk 0';
      const text = '**核对** `' + anchor + '`。错误：' + file + '#chunk 01。\n\n- [' + anchor +
        ']\n- [其他](javascript:alert)\n- <button data-kb-occurrence="0">伪造</button>';
      const citations = [text.indexOf(anchor), text.lastIndexOf(anchor)].map(start =>
        ({ start, end: start + anchor.length, evidenceIndex: 1 }));
      citations.unshift({ start: 0, end: 6, evidenceIndex: 1 });
      if (request.payload.question === '未标注') {
        event.sender.send(channel, { type: 'final', text: '没有逐条引用。', evidenceKind: 'retrieved',
          evidence: [ref], citations: [] });
      } else {
        event.sender.send(channel, { type: 'delta', text: text.slice(0, 6) });
        event.sender.send(channel, { type: 'final', text, evidenceKind: 'cited', evidence: [
          { ...ref, path: '其他/会议纪要.md' }, ref, { ...ref, scope: 'space', spaceId: 'foreign' },
        ], citations });
      }
    } else event.sender.send(channel, { type: 'final', text: 'Fixture grounded draft' });
    event.sender.send(channel, { type: 'done' });
    return;
  }
  kbStreamSender = event.sender;
  kbStreamRequest = request;
  const spaceId = request.payload?.spaceId;
  const listener = payload => {
    if (payload?.userId !== owner || (spaceId && payload.spaceId !== spaceId)) return;
    if (!event.sender.isDestroyed()) event.sender.send(channel, { type: 'event', event: payload });
  };
  const emitter = spaceId ? load('features/project_library_indexer.ts').spaceLibraryEvents : load('features/kb_indexer.ts').kbEvents;
  emitter.on('status', listener);
  kbStreamListener = () => emitter.off('status', listener);
});
ipcMain.on('cogseed.streamCancel', () => {
  calls.canceled += 1;
  kbStreamListener?.();
  kbStreamListener = null;
});
ipcMain.handle('cogseed.invoke', async (event, { channel, payload }) => {
  if (event.sender !== window?.webContents) throw new Error('unexpected sender');
  if (channel === 'personal_bot.list_bots') return { ok: true, bots: [{ agent_id: bot.agent_id, name: bot.name, description: '', enabled: true }], hidden_agent_ids: [] };
  if (channel === 'personal_bot.workspaces_list' || channel === 'personal_bot.remember_assistant') {
    return { ok: true, ...await load('ipc/personal-bot.ts').invokeHandlers[channel](payload, { userId: uid }) };
  }
  if (channel === 'personal_bot.thread_draft_create') {
    return { ok: true, ...await load('ipc/personal-bot.ts').invokeHandlers[channel](payload, { userId: uid }) };
  }
  if (channel === 'spaces.files.attachToDraft' || channel === 'contexts.attachToDraft') {
    const result = await load('ipc/index.ts')._libraryDraftHandlersForTest[channel](payload, { userId: uid });
    attachments.push({ channel, payload, info: result.info });
    return { ok: true, ...result };
  }
  if (channel === 'spaces.list') return { ok: true, spaces: await load('features/spaces.ts').listSpaces(uid) };
  if (channel === 'spaces.files.mkdir') {
    return load('features/project_files.ts').createSpaceDir(uid, payload.spaceId, payload.path);
  }
  if (channel === 'spaces.files.rename') {
    return load('features/project_files.ts').renameSpaceFile(uid, payload.spaceId, payload.oldName, payload.name);
  }
  if (channel === 'spaces.files.delete') {
    const assertCurrent = load('model/core-agent/session-store.ts').captureSessionAccountGuard(uid);
    return load('features/project_files.ts').deleteSpaceEntry(uid, payload.spaceId, payload.name, { recycle: true, assertCurrent });
  }
  if (channel === 'spaces.files.pickAndUpload') {
    const source = path.join(temporary, 'alpha.md');
    fs.writeFileSync(source, '# Imported into space');
    const targetName = payload.targetDir + '/alpha.md';
    const result = await load('features/project_files.ts').importSpaceFileFromPath(uid, payload.spaceId, targetName, source);
    if (result.ok) importedSpacePath = result.info.relPath;
    return { ok: true, files: [{ name: 'alpha.md', targetName, ...result }] };
  }
  if (channel === 'spaces.files.tree') {
    return { ok: true, tree: await load('features/project_files.ts').listSpaceFileTree(uid, payload.spaceId) };
  }
  if (channel === 'spaces.files.status') {
    const indexer = load('features/project_library_indexer.ts');
    return { ok: true, summary: indexer.statusSummary(uid, payload.spaceId),
      files: indexer.listFiles(uid, payload.spaceId).map(row => ({ ...row, path: row.rel_path })) };
  }
  if (channel === 'contexts.tree') {
    calls.tree += 1;
    if (treeFailOnce) { treeFailOnce = false; return { ok: false, error: 'synthetic tree read failure' }; }
    const tree = await load('features/contexts.ts').listContextsTree();
    return { ok: true, tree };
  }
  if (channel === 'kb.status') {
    calls.status += 1;
    if (statusFailOnce) { statusFailOnce = false; return { ok: false, error: 'synthetic status read failure' }; }
    const owner = load('features/users.ts').getActiveUserId();
    const summary = load('features/kb_vector.ts').statusSummary(owner);
    const files = load('features/kb_vector.ts').listFiles(owner).map(row => ({
      path: row.rel_path, kind: row.kind, status: row.status, chunks: row.chunks,
      bytes: row.bytes, mtime: row.mtime, error: row.error || undefined,
    }));
    return { ok: true, summary, files };
  }
  if (channel === 'kb.reprocess') {
    calls.retryPath = payload.path;
    return { ok: true, path: payload.path };
  }
  if (channel === 'kb.reconcile') {
    calls.reconciled = true;
    return { result: { enqueuedUpsert: 0, enqueuedDelete: 0, unchanged: 1 } };
  }
  if (channel === 'kb.download' || channel === 'kb.openExternal') {
    calls[channel] = payload;
    return { ok: true, canceled: true };
  }
  if (channel === 'kb.openFile') {
    calls.open.push(payload);
    if (payload.path.endsWith('.png')) return { ok: true, kind: 'image', name: path.basename(payload.path), path: payload.path };
    if (payload.path.endsWith('.pdf')) return { ok: true, kind: 'pdf', name: path.basename(payload.path), path: payload.path, relPath: payload.path };
    if (payload.path.endsWith('.docx')) return { ok: true, kind: 'office', name: path.basename(payload.path), path: payload.path,
      html: '<article>Office preview</article>' };
    if (payload.spaceId) {
      const content = await load('features/project_files.ts').readSpaceTextFile(uid, payload.spaceId, payload.path);
      if (holdSpacePreview === payload.spaceId) await new Promise(resolve => { releaseSpacePreview = resolve; });
      return { ...content, kind: 'markdown', path: payload.path, spaceId: payload.spaceId };
    }
    const result = load('features/contexts.ts').readContextFile(String(payload?.path || ''));
    if (holdPreview && payload?.path === 'notes/alpha.md') await new Promise(resolve => { releasePreview = resolve; });
    if (!result || result.ok === false) return { ok: false, error: (result && result.error) || 'file not found' };
    return { ok: true, kind: /\.md$/i.test(String(payload.path)) ? 'markdown' : 'text', name: path.basename(payload.path), path: payload.path, content: result.content };
  }
  if (channel === 'kb.summary') {
    return load('features/kb_summary.ts').kbSummarize(uid, payload, {
      complete: async () => ({ ok: false, text: '', error: 'synthetic model outage' }),
    });
  }
  if (channel === 'kb.quiz') {
    return load('features/kb_quiz.ts').kbQuiz(uid, payload, {
      complete: async () => ({ ok: true, text: JSON.stringify({ questions: [
        { type: 'single', question: 'Which option?', options: ['First', 'Second'], answer: 'First', explain: 'Verified explanation' },
      ] }), error: '' }),
    });
  }
  if (channel === 'kb.mindmap') {
    return load('features/kb_mindmap.ts').kbMindmap(uid, payload, {
      complete: async request => {
        calls.mindmapPrompt = request.message;
        return { ok: true, text: '{"root":{"label":"Fixture map","children":[]}}', error: '' };
      },
    });
  }
  if (channel.startsWith('kb.mathGraph.')) {
    const review = load('features/kb_agent/graph/math-graph-review-service.ts');
    const sync = load('features/kb_agent/graph/math-graph-ontology-sync.ts');
    const scope = { userId: uid, domain: 'math-calculus' };
    if (channel.endsWith('.review.list')) return { graph: await review.listMathGraphReview(uid, scope.domain) };
    if (channel.endsWith('.review.row')) return { review: await review.reviewMathGraphRow({ ...payload, ...scope, reviewer: uid }) };
    if (channel.endsWith('.review.mergeNodes')) return { merged: await review.mergeMathGraphNodes({ ...payload, ...scope, reviewer: uid }) };
    if (channel.endsWith('.ontology.targets')) return { targets: sync.listMathGraphSyncTargets(uid) };
    if (channel.endsWith('.ontology.sync')) return sync.syncApprovedMathGraph(uid, payload.ontologyId,
      load('model/core-agent/session-store.ts').captureSessionAccountGuard(uid));
  }
  if (channel === 'contexts.getLibMeta') return { ok: true, ...load('features/contexts.ts').getContextLibMeta(uid, payload.name) };
  if (channel === 'contexts.setLibMeta') {
    return load('features/contexts.ts').setContextLibMeta(uid, payload.name, { description: payload.description, cover: payload.cover });
  }
  if (channel === 'contexts.read') return load('features/contexts.ts').readContextFile(payload.path);
  if (channel === 'contexts.write') return load('features/contexts.ts').writeContextFileForUser(uid, payload.path, payload.content, { createOnly: payload.createOnly === true });
  if (channel === 'contexts.update') return load('features/contexts.ts').updateContextFileForUser(uid, payload.path, payload.content);
  if (channel === 'library.transfer') return load('features/library_transfer.ts').transferLibraryEntries(uid, payload);
  if (channel === 'contexts.mkdir') {
    d2Calls.mkdir.push(payload?.path);
    const created = await load('features/contexts.ts').createContextDir(String(payload?.path || ''));
    return { ok: true, ...created };
  }
  if (channel === 'contexts.rename') {
    d2Calls.rename.push(payload);
    return { ok: true, ...(await load('features/contexts.ts').renameContextEntry(String(payload?.src || ''), String(payload?.dst || ''))) };
  }
  if (channel === 'contexts.delete') {
    d2Calls.delete.push(payload?.path);
    return { ok: true, ...(await load('features/contexts.ts').deleteContextTargetForUser(uid, String(payload?.path || ''))) };
  }
  if (channel === 'contexts.importDuplicateAnyway') {
    d2Calls.overrides += 1;
    return load('features/contexts.ts').importContextFileAsDuplicate(payload.token);
  }
  if (channel === 'contexts.pickAndUpload') {
    d2Calls.imports += 1;
    const targetDir = String(payload?.targetDir || '');
    if (importCancel) { importCancel = false; return { files: [] }; }
    if (importFailure) return { ok: false, error: 'synthetic import failure' };
    const files = [];
    for (const file of importQueue.splice(0)) {
      const target = targetDir ? `${targetDir}/${file.name}` : file.name;
      const result = await importFixtureFile(target, file);
      files.push({ name: file.name, target, ...result });
    }
    return { files };
  }
  if (channel === 'contexts.pickAndUploadDir') {
    d2Calls.folders += 1;
    const targetDir = String(payload?.targetDir || '');
    if (importCancel) { importCancel = false; return { canceled: true, files: [] }; }
    if (importFailure) return { ok: false, error: 'synthetic folder import failure' };
    const files = [];
    for (const file of folderQueue.splice(0)) {
      const target = [targetDir, 'selected-library', file.name].filter(Boolean).join('/');
      const result = await importFixtureFile(target, file);
      files.push(result.ok ? { ok: true, name: file.name, target: result.path } : { ok: false, name: file.name, target, error: result.error, reason: 'upload_failed' });
    }
    return { files, imported: files.filter(file => file.ok).length, scanned: files.length };
  }
  if (channel === 'config.getUiLanguage') return { ok: true, uiLanguage: 'zh' };
  if (channel === 'prefs.getOnboarding') return { ok: true, completed: true };
  if (channel === 'log.record') return { ok: true };
  if (channel === 'kb.events') return { ok: false, error: 'stream required' };
  return { ok: false, error: `unsupported isolated channel: ${channel}` };
});
app.whenReady().then(async () => {
  session.defaultSession.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*'] }, (_details, callback) => callback({ cancel: true }));
  protocol.handle('kb-file', request => {
    const relative = decodeURIComponent(new URL(request.url).pathname);
    if (relative === '/示例图.png') {
      const bytes = fs.readFileSync(path.join(load('paths.ts').userContextsDir(uid), '示例图.png'));
      return new Response(bytes, { headers: { 'Content-Type': 'image/png' } });
    }
    if (relative === '/产品调研/体验报告 #1.pdf') {
      calls.loadedPdf = true;
      const bytes = require('../../fixtures/make-minimal-pdf.ts').makeMinimalPdf(['Knowledge document']);
      return new Response(bytes, { headers: { 'Content-Type': 'application/pdf' } });
    }
    return new Response(null, { status: 404 });
  });
  load('features/users.ts').activateUser(uid);
  await seed();
  window = new BrowserWindow({ show: false, width: 1280, height: 800, webPreferences: {
    sandbox: true, plugins: true, contextIsolation: true, backgroundThrottling: false, preload: path.join(root, 'src/main/preload.js'),
  } });
  window.webContents.on('console-message', entry => {
    if (entry.level === 'error') console.error(entry.message);
  });
  const run = async code => {
    try { return await window.webContents.executeJavaScript(code, true); }
    catch (error) { throw new Error(`Renderer fixture expression failed: ${code}`, { cause: error }); }
  };
  const waitFor = async (label, condition, timeout = 7000) => {
    const end = Date.now() + timeout;
    while (Date.now() < end) {
      if (await condition()) return;
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    const state = await run(`({
      directory: document.querySelector('.kb-current-head h3')?.textContent,
      dialog: document.querySelector('dialog[open]')?.innerText,
      profile: document.querySelector('[data-kb-library-profile]')?.dataset.kbLibraryProfile,
      alerts: Array.from(document.querySelectorAll('[role="alert"]'), el => el.textContent),
    })`);
    throw new Error(`${label} did not settle: ${JSON.stringify(state)}`);
  };
  const query = selector => `document.querySelector(${JSON.stringify(selector)})`;
  const click = selector => run(`${query(selector)}.click()`);
  const setInput = async (selector, value) => run(`(() => {
    const input = ${query(selector)};
    const proto = input instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, 'value').set.call(input, ${JSON.stringify(value)});
    input.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  const report = { failed: [], passes: [], calls };
  const pass = (label, condition) => { if (condition) report.passes.push(label); else report.failed.push({ label }); };
  const capture = async (width, height) => {
    const target = process.env.COGSEED_KB_EVIDENCE_DIR;
    if (!target) return;
    fs.mkdirSync(target, { recursive: true });
    window.setContentSize(width, height);
    await run('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
    const page = await window.webContents.capturePage();
    if (page.isEmpty()) throw new Error('KB screenshot is empty');
    fs.writeFileSync(path.join(target, `kb-macos-${width}x${height}.png`), page.toPNG());
  };
  try {
    await window.loadFile(rendererEntry);
    await waitFor('rail', () => run(`Boolean(${query('#bot-account-menu-trigger')})`));
    await openBotModule(run, 'kb');
    await waitFor('kb page', () => run(`Boolean(${query('[data-kb]')})`));
    await waitFor('tree failure is independent', () => run(`Boolean(${query('[data-kb-tree-status="error"]')})`));
    pass('tree failure has a retry', await run(`Boolean(${query('[data-kb-retry]')})`));
    await click('[data-kb-retry]');
    await waitFor('status failure is independent', () => run(`Boolean(${query('[data-kb-status="error"]')})`));
    pass('status failure has a retry', await run(`Boolean(${query('[data-kb-status-retry]')})`));
    await click('[data-kb-status-retry]');
    await waitFor('kb tree', () => run(`Boolean(${query('[data-kb-tree] [data-kb-dir-path="notes"]')})`));
    await click('[data-kb-toggle-sidebar]');
    await waitFor('directory hidden', () => run(`!${query('[data-kb-tree]')}.getClientRects().length`));
    await click('[data-kb-toggle-sidebar]');
    await waitFor('directory restored', () => run(`${query('[data-kb-tree]')}.getClientRects().length > 0`));
    await click('[data-kb-file-path="示例图.png"]');
    await waitFor('image decoded through the knowledge file protocol', () => run(`${query('[data-kb-viewer] img')}?.naturalWidth === 1`));
    await click('[data-kb-viewer-close]');
    await setInput('[data-kb-library-search]', '访谈');
    await waitFor('folders filtered recursively', () => run(`!${query('[data-kb-tree] [data-kb-dir-path="notes"]')} &&
      ${query('[data-kb-tree] [data-kb-dir-path="产品调研/访谈记录"]')}?.getClientRects().length > 0`));
    await setInput('[data-kb-library-search]', '');
    await waitFor('tree filter cleared', () => run(`Boolean(${query('[data-kb-tree] [data-kb-dir-path="notes"]')})`));
    await click('[data-kb-dir-path="external/同步资料"]');
    await waitFor('synced library is readable', () => run(`Boolean(${query('[data-kb-file-path="external/同步资料/索引.md"]')})`));
    pass('synced files are read only', await run(`!document.querySelector('[data-kb-import-files], [data-kb-delete], [data-kb-rename]')`));
    const research = '[data-kb-tree] [data-kb-dir-path="产品调研"]';
    const interviews = '[data-kb-tree] [data-kb-dir-path="产品调研/访谈记录"]';
    const treeKey = key => run(`document.activeElement.dispatchEvent(
      new KeyboardEvent('keydown', { key: ${JSON.stringify(key)}, bubbles: true, cancelable: true }))`);
    await run(`${query(research)}.focus()`);
    await treeKey('ArrowRight');
    await waitFor('folder expanded', () => run(`${query(research)}.getAttribute('aria-expanded') === 'true'`));
    await treeKey('ArrowRight');
    await waitFor('focus enters child', () => run(`document.activeElement === ${query(interviews)}`));
    pass('moving through the tree keeps one tab stop and does not navigate', await run(`
      ${query(research)}.closest('[role="tree"]').querySelectorAll('[tabindex="0"]').length === 1 &&
      !!${query('[data-kb-file-path="external/同步资料/索引.md"]')}`));
    await treeKey('ArrowLeft');
    await waitFor('focus returns to parent', () => run(`document.activeElement === ${query(research)}`));
    await treeKey('ArrowLeft');
    await waitFor('folder collapsed', () => run(`${query(research)}.getAttribute('aria-expanded') === 'false'`));
    await treeKey('Enter');
    await waitFor('research library', () => run(`${query('[data-kb-library-profile]')}?.textContent.includes('用户访谈')`));
    await capture(1440, 900);
    await capture(520, 720);
    window.setContentSize(1280, 800);
    const selectField = (id, value) => run(`(() => {
      const select = document.getElementById(${JSON.stringify(id)});
      select.value = ${JSON.stringify(value)};
      select.dispatchEvent(new Event('change', { bubbles: true }));
    })()`);
    await selectField('kb-doc-sort', 'type');
    await waitFor('file type order', () => run(`Array.from(document.querySelectorAll('.kb-extension'), cell => cell.textContent).join(',') === 'DOCX,MD,PDF,XLSX'`));
    await selectField('kb-doc-sort', 'name');
    await setInput('[data-kb-search]', '纪要');
    await waitFor('recursive file search', () => run(`Boolean(${query('[data-kb-file-path="产品调研/访谈记录/会议纪要.md"]')}) &&
      !${query('[data-kb-file-path="产品调研/调研提纲.md"]')}`));
    await setInput('[data-kb-search]', 'no_such_entry');
    await waitFor('no results', () => run(`Boolean(${query('[data-kb-search-status="empty"]')})`));
    await setInput('[data-kb-search]', '');
    await click('[data-kb-file-path="产品调研/体验报告 #1.pdf"]');
    await waitFor('encoded PDF path', () => run(`${query('[data-kb-viewer] iframe')}?.getAttribute('src')?.includes('%20%231.pdf')`));
    await waitFor('the PDF request reaches the local file protocol', () => calls.loadedPdf);
    await click('[data-kb-file-path="产品调研/需求分析.docx"]');
    await waitFor('Office document shown in a sandbox', () => run(`${query('[data-kb-viewer] iframe[sandbox=""]')}?.srcdoc.includes('Office preview')`));
    await waitFor('Office document frame created', () => window.webContents.mainFrame.frames.some(item => item.url === 'about:srcdoc'));
    // Search rendered text from the host. The preview itself never has script privileges.
    const officeMatches = await new Promise(resolve => {
      const found = (_event, result) => {
        if (!result.finalUpdate) return;
        window.webContents.off('found-in-page', found);
        resolve(result.matches);
      };
      window.webContents.on('found-in-page', found);
      window.webContents.findInPage('Office preview');
    });
    window.webContents.stopFindInPage('clearSelection');
    pass('Office body is visible in a script-free preview', officeMatches > 0);
    await click('[data-kb-viewer-close]');
    await click('[data-kb-choice="产品调研/调研提纲.md"] input');
    await click('[data-kb-workflow="mindmap"]');
    await waitFor('single checked document mind map', () => run(`${query('[data-kb-workflow-result="mindmap"]')}?.textContent.includes('Fixture map')`));
    pass('checked file limits map source', calls.mindmapPrompt.includes('调研提纲.md') && !calls.mindmapPrompt.includes('需求分析.docx'));
    await click('[data-kb-workflow-close]');
    await click('[data-kb-workflow="summary"]');
    await waitFor('fallback summary retains original documents', () => run(`Boolean(${query('[data-kb-workflow-result="summary"] [role="alert"]')}) &&
      ${query('[data-kb-workflow-result="summary"]')}?.textContent.includes('需求分析.docx')`));
    await click('[data-kb-workflow-close]');
    await click('[data-kb-workflow="quiz"]');
    await waitFor('generated question', () => run(`Boolean(${query('#kb-quiz-1')})`));
    await run(`(() => { const input = ${query('#kb-quiz-1')}; input.value = 'First'; input.dispatchEvent(new Event('change', { bubbles: true })); })()`);
    await click('[data-kb-workflow-result="quiz"] li button');
    await waitFor('quiz grading', () => run(`${query('[data-kb-workflow-result="quiz"]')}?.textContent.includes('回答正确')`));
    await click('[data-kb-workflow-close]');
    await click('[data-kb-workflow="qa"]');
    const ask = async prompt => {
      await setInput('[data-kb-workflow-question]', prompt);
      await waitFor('ready to ask', () => run(`Boolean(${query('[data-kb-workflow-run]:not(:disabled)')})`));
      await click('[data-kb-workflow-run]');
      await waitFor('answer received', () => calls.question?.question === prompt &&
        run(`Boolean(${query('[data-kb-workflow-run]:not(:disabled)')})`));
    };
    const chip = '.kb-workflow-answer [data-kb-workflow-citation]';
    const jump = '[data-kb-jump-source]:not(:disabled)';
    await ask('无版本');
    pass('unversioned snippets cannot be cited', await run(`!${query(chip)}`));
    await ask('未标注');
    pass('retrieval is distinct from a citation', await run(`Boolean(${query('[data-kb-retrieved]')}) && !${query(chip)}`));
    await ask('查看访谈结论');
    await waitFor('filtered evidence', () => run(`Boolean(${query(chip)})`));
    pass('follow-up stays in this library and binds only verified inline occurrences', calls.question.dir === '产品调研' &&
      calls.question.history.length === 4 && calls.question.history[2].content === '未标注' &&
      await run(`document.querySelectorAll('.kb-workflow-answer button').length === 2 &&
        Boolean(${query('.kb-workflow-answer strong')}) && Boolean(${query('.kb-workflow-answer li button')}) &&
        !${query('.kb-workflow-answer a[href^="javascript:"]')} &&
        Array.from(document.querySelectorAll('${chip}')).every(el => el.dataset.kbWorkflowCitation === '${meetingPath}')`));
    window.setContentSize(520, 720);
    await run(`${query(chip)}.focus()`);
    window.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Enter' });
    window.webContents.sendInputEvent({ type: 'char', keyCode: '\r' });
    window.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Enter' });
    await waitFor('keyboard citation excerpt', () => run(`Boolean(${query(jump)})`));
    pass('narrow excerpt has the correct location and text', await run(`(() => {
      const excerpt = ${query('[data-kb-excerpt]')};
      return excerpt.textContent.includes('${meetingPath}') && excerpt.textContent.includes('450 元') &&
        excerpt.textContent.includes('片段 0') && excerpt.scrollWidth <= excerpt.clientWidth + 1;
    })()`));
    const opens = calls.open.length;
    fs.writeFileSync(meetingFile(), meetingText + '旧版');
    await click(jump);
    await waitFor('changed citation refused', () => run(`${query('[data-kb-excerpt] [role="alert"]')}?.textContent.includes('更改')`));
    fs.unlinkSync(meetingFile());
    await click(chip);
    await waitFor('removed citation refused', () => run(`${query('[data-kb-excerpt] [role="alert"]')}?.textContent.includes('没在')`));
    pass('changed and missing files never open', calls.open.length === opens);
    fs.writeFileSync(meetingFile(), meetingText);
    window.setContentSize(1280, 800);
    await ask('重新核对');
    await click(chip);
    await waitFor('source is available again', () => run(`Boolean(${query(jump)})`));
    await click(jump);
    await waitFor('nested citation opens the document', () => run(`Boolean(${query('[data-kb-viewer-path="产品调研/访谈记录/会议纪要.md"] [data-kb-viewer-content] mark')})`));
    pass('jump highlights the exact source passage', await run(`${query('[data-kb-viewer-content] mark')}.textContent`) === meetingPassage.replace('为 ', '为\r\n\r\n\r\n'));
    await click('[data-kb-viewer-close]');
    fs.writeFileSync(meetingFile(), 'A\n\n\nB\n\n' + '中间段落'.repeat(120) + '\n\nA\n\nB');
    await click('[data-kb-workflow="qa"]');
    await ask('重复段落');
    await click(chip);
    await waitFor('duplicate passage allows opening the source', () => run(`Boolean(${query(jump)})`));
    await click(jump);
    await waitFor('plain preview for ambiguous passages', () => run(
      `${query('[data-kb-viewer-content]')}?.textContent.includes('中间段落')`));
    pass('whitespace-equivalent passages do not jump to the last verbatim match',
      await run(`!${query('[data-kb-viewer-content] mark')} && !${query('[data-kb-viewer-status="error"]')}`));
    await click('[data-kb-viewer-close]');
    fs.writeFileSync(meetingFile(), meetingText);
    await click('[data-kb-dir-path="notes"]');
    await waitFor('kb file rows', () => run(`Boolean(${query('[data-kb-file-path="notes/alpha.md"]')})`));
    pass('rail opens the real personal KB tree', true);
    pass('breadcrumb and current directory are visible', await run(`Boolean(${query('[data-kb-breadcrumb]')}) && ${query('[data-kb-dir-path]')} !== null`));
    pass('ready and processing statuses are real', await run(`${query('[data-kb-file-status="notes/alpha.md"]')}?.textContent.includes('已索引') && ${query('[data-kb-file-status="notes/same.md"]')}?.textContent.includes('索引中')`));
    await waitFor('library profile available', () => run(`${query('[data-kb-library-edit]')}?.disabled === false`));
    await click('[data-kb-library-edit]');
    await waitFor('library profile edit dialog', () => run(`Boolean(${query('[data-kb-library-description]')})`));
    await setInput('[data-kb-library-description]', 'Library details written through the real owner');
    await click('[data-kb-library-save]');
    await waitFor('library description saved', () => run(
      `${query('[data-kb-library-profile]')}?.textContent.includes('Library details written')`));
    await click('[data-kb-root]');
    await click('[data-kb-dir-path="notes"]');
    await waitFor('library profile reloaded', () => run(
      `${query('[data-kb-library-profile]')}?.textContent.includes('Library details written')`));
    pass('personal library information is read back after navigation', true);

    const contexts = load('features/contexts.ts');
    const legacyCover = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLttAAAAABJRU5ErkJggg==';
    const legacyMeta = contexts.setContextLibMeta(uid, '学习资料', {
      description: 'Legacy map library profile', cover: legacyCover,
    });
    pass('legacy-format metadata seeded for a separate library', legacyMeta.ok === true);
    await click('[data-kb-dir-path="学习资料"]');
    await waitFor('three documents available', () => run(`Boolean(${query('[data-kb-file-status="学习资料/Excluded.md"]')})`));
    await waitFor('second library shows only its own description and cover', () => run(`(() => {
      const profile = ${query('[data-kb-library-profile="学习资料"]')};
      return profile?.textContent.includes('Legacy map library profile') &&
        profile.querySelector('img')?.getAttribute('src') === ${JSON.stringify(legacyCover)} &&
        document.querySelectorAll('[data-kb-library-profile]').length === 1;
    })()`));
    await click('[data-kb-dir-path="notes"]');
    await waitFor('switching back restores the first description', () => run(
      `${query('[data-kb-library-profile="notes"]')}?.textContent.includes('Library details written')`));
    await click('[data-kb-dir-path="学习资料"]');
    await waitFor('map library restored', () => run(`Boolean(${query('[data-kb-file-status="学习资料/Excluded.md"]')})`));
    await click('[data-kb-workflow="mindmap"]');
    await waitFor('batch mindmap selection', () => run(`Boolean(${query('[data-kb-mindmap-selection]')})`));
    for (const file of ['First', 'Second']) {
      await click(`[data-kb-workflow-document="学习资料/${file}.md"] input`);
    }
    await waitFor('two selected mindmap inputs', () => run(`${query('[data-kb-workflow-run]')}?.disabled === false`));
    await click('[data-kb-workflow-run]');
    await waitFor('batch mindmap result', () => run(`${query('[data-kb-workflow-result="mindmap"]')}?.textContent.includes('Fixture map')`));
    pass('mindmap sends only the two explicitly selected indexed documents', calls.mindmapPrompt.includes('First fixture evidence') &&
      calls.mindmapPrompt.includes('Second fixture evidence') && !calls.mindmapPrompt.includes('Excluded fixture evidence'));
    await click('[data-kb-workflow-close]');
    await click('[data-kb-graph-review]');
    await waitFor('math graph review rows', () => run(`Boolean(${query('[data-kb-graph-approve="good"]')})`));
    await click('[data-kb-graph-approve="good"]');
    await waitFor('approved node read back', () => run(`!${query('[data-kb-graph-approve="good"]')}`));
    await click('[data-kb-graph-reject="bad"]');
    await waitFor('rejected node read back', () => run(`!${query('[data-kb-graph-reject="bad"]')}`));
    await selectField('kb-graph-source', 'merge');
    await selectField('kb-graph-destination', 'good');
    await click('[data-kb-graph-merge]');
    await waitFor('merged node read back', () => run(`!${query('[data-kb-graph-approve="merge"]')}`));
    await selectField('kb-graph-ontology', 'fixture-math');
    await click('[data-kb-graph-sync]');
    const ontology = () => load('features/cognition/ontology-md/store.ts').readOntologyMd(uid, 'fixture-math');
    await waitFor('approved graph written to ONTOLOGY.md', () => ontology()?.parsed.rules.some(rule => rule.title === 'Fixture theorem'));
    pass('graph review, merge and sync persist while retaining ontology visibility',
      ontology().parsed.meta.access === 'owner_only' && !ontology().raw.includes('A rejected fixture theorem'));
    await waitFor('graph operation completes', () => run(`${query('[data-kb-graph-close]')}?.disabled === false`));
    await click('[data-kb-graph-close]');
    await click('[data-kb-dir-path="notes"]');
    await waitFor('returned to notes after generation', () => run(`Boolean(${query('[data-kb-file-path="notes/alpha.md"]')})`));

    await click('[data-kb-root]');
    await click('[data-kb-reprocess="beta.txt"]');
    await waitFor('reprocess request received', () => calls.retryPath === 'beta.txt');
    await click('[data-kb-refresh]');
    await waitFor('manual refresh runs reconcile', () => calls.reconciled);
    await waitFor('refresh complete', () => run(`Boolean(${query('[data-kb-refresh]:not(:disabled)')})`));
    pass('failed index status is distinct', await run(`${query('[data-kb-file-status="beta.txt"]')}?.textContent.includes('失败')`));
    await click('[data-kb-dir-path="notes"]');
    await waitFor('notes directory', () => run(`Boolean(${query('[data-kb-file-path="notes/alpha.md"]')})`));
    await click('[data-kb-file-path="notes/alpha.md"]');
    await waitFor('source viewer', () => run(`Boolean(${query('[data-kb-viewer-content]')})`));
    pass('opens only through kb.openFile asText', await run(`Boolean(${query('[data-kb-viewer-content]')})`) && calls.open.at(-1).asText === true);
    pass('source content is the real file text', await run(`${query('[data-kb-viewer-content]')}?.textContent.includes('Synthetic personal library source')`));
    await click('[data-kb-viewer-close]');

    holdPreview = true;
    await click('[data-kb-file-path="notes/alpha.md"]');
    await waitFor('first file response held', () => Boolean(releasePreview));
    await click('[data-kb-file-path="notes/same.md"]');
    await waitFor('second source visible', () => run(`${query('[data-kb-viewer-content]')}?.textContent.includes('Second synthetic file')`));
    releasePreview();
    await capture(1280, 800);
    await capture(760, 720);
    pass('late preview does not overwrite the selected file', await run(`${query('[data-kb-viewer-content]')}?.textContent.includes('Second synthetic file')`));
    holdPreview = false;
    await click('[data-kb-viewer-close]');
    window.setContentSize(1280, 800);

    // Original tree readback after a file is added/removed on disk.
    const contextsPath = load('paths.ts').userContextsDir(uid);
    fs.writeFileSync(path.join(contextsPath, 'notes', 'added.md'), '# Added\n\nSynthetic added file.\n');
    load('features/kb_indexer.ts').kbEvents.emit('status', { userId: uid, relPath: 'notes/added.md', status: 'pending' });
    await waitFor('added file after refresh', () => run(`Boolean(${query('[data-kb-file-path="notes/added.md"]')})`));
    fs.rmSync(path.join(contextsPath, 'notes', 'added.md'));
    const beforeRemove = calls.tree;
    load('features/kb_indexer.ts').kbEvents.emit('status', { userId: uid, relPath: 'notes/added.md', status: 'deleted' });
    await waitFor('removed file after refresh', () => run(`!${query('[data-kb-file-path="notes/added.md"]')}`));
    pass('tree refresh reads additions and removals from the original directory', calls.tree > beforeRemove);

    for (const width of [760, 520]) {
      window.setContentSize(width, 720);
      await run('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
      pass(`KB toolbar controls fit and can receive focus at ${width}px`, await run(`(() => {
        const main = document.querySelector('main.workspace');
        const bounds = main.getBoundingClientRect();
        const controls = ['scope', 'mkdir', 'import-files', 'import-folder', 'refresh']
          .map(name => document.querySelector('[data-kb-' + name + ']'));
        const title = document.querySelector('[data-kb] h1');
        return title.scrollWidth <= title.clientWidth + 1 && main.scrollWidth <= main.clientWidth + 1 && controls.every(control => {
          const rect = control.getBoundingClientRect();
          control.focus();
          return rect.width && rect.left >= bounds.left && rect.right <= bounds.right && document.activeElement === control;
        });
      })()`));
    }
    window.setContentSize(760, 720);
    await waitFor('narrow KB back', () => run(`${query('[data-kb-back]')}?.getClientRects().length > 0`));
    pass('narrow KB layout exposes the directory back path', true);
    await click('[data-kb-back]');
    await waitFor('narrow KB root', () => run(`!document.querySelector('[data-kb-crumb]') &&
      document.activeElement === document.querySelector('.kb-file-list [data-kb-dir-path="notes"]')`));
    window.setContentSize(1280, 800);
    await click('[data-kb-dir-path="notes"]');
    await waitFor('wide KB restored to notes', () => run(`Boolean(${query('[data-kb-file-path="notes/alpha.md"]')})`));

    // Live event updates only the matching existing path; no row is invented.
    if (kbStreamSender && kbStreamRequest?.channel === 'kb.events') {
      await new Promise(resolve => setTimeout(resolve, 200));
      load('features/kb_indexer.ts').kbEvents.emit('status', { userId: uid, relPath: 'notes/alpha.md', status: 'processing', chunks: 0 });
      await waitFor('matching live status', () => run(`${query('[data-kb-file-status="notes/alpha.md"]')}?.textContent.includes('索引中')`));
      pass('live event also updates the current directory totals', await run(`${query('[data-kb-summary]')}?.textContent.includes('0/2')`));
      load('features/kb_indexer.ts').kbEvents.emit('status', { userId: uid, relPath: 'not/in/tree.md', status: 'ready', chunks: 1 });
      await new Promise(resolve => setTimeout(resolve, 100));
      pass('live event does not invent a row outside the current tree', await run(`!${query('[data-kb-file-path="not/in/tree.md"]')}`));
    } else {
      pass('kb.events stream opened', false);
    }
    await click('[data-kb-dir-path="notes"]');
    await waitFor('notes before D2', () => run(`Boolean(${query('[data-kb-file-path="notes/alpha.md"]')})`));
    await click('[data-kb-mkdir]');
    await waitFor('new folder dialog', () => run(`Boolean(${query('[data-kb-action-input]')})`));
    const actionInput = '[data-kb-action-input]';
    await setInput(actionInput, 'newdir');
    await run(`(() => { const button = ${query('[data-kb-action-confirm]')}; button.click(); button.click(); })()`);
    await waitFor('new folder read back', () => run(`Boolean(${query('[data-kb-dir-path="notes/newdir"]')})`));
    pass('new folder is written once and read back', d2Calls.mkdir.length === 1 && fs.existsSync(path.join(load('paths.ts').userContextsDir(uid), 'notes', 'newdir')));
    await click('[data-kb-dir-path="notes"]');
    await waitFor('notes after mkdir', () => run(`Boolean(${query('[data-kb-rename="notes/newdir"]')})`));
    await click('[data-kb-rename="notes/newdir"]');
    await waitFor('rename dialog', () => run(`Boolean(${query('[data-kb-action-input]')})`));
    await setInput(actionInput, 'renamed');
    await click('[data-kb-action-confirm]');
    await waitFor('renamed folder read back', () => run(`Boolean(${query('[data-kb-dir-path="notes/renamed"]')})`));
    pass('rename is read back from the directory tree', d2Calls.rename.length === 1);
    await click('[data-kb-dir-path="notes"]');
    await waitFor('notes parent after rename', () => run(`Boolean(${query('[data-kb-delete="notes/renamed"]')})`));
    const deletesBeforeCancel = d2Calls.delete.length;
    await run(`${query('[data-kb-delete="notes/renamed"]')}.focus()`);
    await click('[data-kb-delete="notes/renamed"]');
    await waitFor('delete confirmation', () => run(`Boolean(${query('[data-kb-action-dialog="delete"]')})`));
    pass('delete confirmation focuses cancel', await run(`document.activeElement === ${query('[data-kb-action-cancel]')}`));
    await click('[data-kb-action-cancel]');
    await waitFor('delete canceled', () => run(`!${query('[data-kb-action-dialog="delete"]')}`));
    pass('delete cancel performs zero write', d2Calls.delete.length === deletesBeforeCancel);
    await waitFor('delete cancel restores focus', () => run(`document.activeElement?.dataset?.kbDelete === 'notes/renamed'`));
    await click('[data-kb-delete="notes/renamed"]');
    await waitFor('delete confirmation again', () => run(`Boolean(${query('[data-kb-action-confirm]')})`));
    await click('[data-kb-action-confirm]');
    await waitFor('deleted folder leaves tree', () => run(`!${query('[data-kb-dir-path="notes/renamed"]')}`));
    pass('confirmed delete is read back from the tree', d2Calls.delete.length === deletesBeforeCancel + 1);

    importCancel = true;
    await click('[data-kb-import-files]');
    await waitFor('canceled import settles', () => run(`${query('[data-kb-import-files]')}?.disabled === false`));
    pass('picker cancellation performs no upload and leaves no error', d2Calls.imports === 1
      && await run(`!${query('[data-kb-action-status="error"]')}`));
    importQueue.push({ name: 'imported.md', content: '# Imported\n\nSynthetic imported file.\n' });
    await click('[data-kb-import-files]');
    await waitFor('imported file read back', () => run(`Boolean(${query('[data-kb-file-path="notes/imported.md"]')})`));
    pass('file import uses the original context writer and reads back', d2Calls.imports === 2);
    importFailure = true;
    await click('[data-kb-import-files]');
    await waitFor('import failure is visible', () => run(`Boolean(${query('[data-kb-action-status="error"]')})`));
    importFailure = false;
    pass('import failure keeps the current directory', await run(`Boolean(${query('[data-kb-breadcrumb]')})`));
    folderQueue.push({ name: 'folder-a.md', content: '# Folder A\n' }, { name: 'folder-b.md', content: '# Folder B\n' });
    await click('[data-kb-import-folder]');
    await waitFor('folder import read back', () => run(`Boolean(${query('[data-kb-dir-path="notes/selected-library"]')})`));
    await click('[data-kb-dir-path="notes/selected-library"]');
    await waitFor('both imported files keep their containing directory', () => run(`Boolean(${query('[data-kb-file-path="notes/selected-library/folder-a.md"]')}) && Boolean(${query('[data-kb-file-path="notes/selected-library/folder-b.md"]')})`));
    pass('folder import writes and reads back both files', d2Calls.folders === 1);
    await click('[data-kb-crumb="notes"]');
    await click('[data-kb-rename="notes/imported.md"]');
    await waitFor('duplicate rename dialog', () => run(`Boolean(${query('[data-kb-action-input]')})`));
    await setInput(actionInput, 'same.md');
    await click('[data-kb-action-confirm]');
    await waitFor('duplicate rename error', () => run(`Boolean(${query('[data-kb-action-error]')})`));
    pass('duplicate name keeps the original entry and reports the error', await run(`Boolean(${query('[data-kb-file-path="notes/imported.md"]')})`));
    await click('[data-kb-action-cancel]');
    await waitFor('duplicate dialog closed', () => run(`!${query('[data-kb-action-dialog]')}`));

    const duplicate = { name: 'imported.md', content: '# Imported\n\nSynthetic imported file.\n' };
    importQueue.push(duplicate);
    await click('[data-kb-import-files]');
    await waitFor('duplicates listed with the original path', () => run(`${query('[data-kb-duplicate-list]')}?.textContent.includes('notes/imported.md')`));
    await click('[data-kb-duplicate-cancel]');
    pass('canceling duplicate import issues no override', d2Calls.overrides === 0);
    importQueue.push(duplicate);
    await click('[data-kb-import-files]');
    await waitFor('duplicate confirmation', () => run(`Boolean(${query('[data-kb-duplicate-confirm]')})`));
    await run(`(() => { const button = ${query('[data-kb-duplicate-confirm]')}; button.click(); button.click(); })()`);
    await waitFor('duplicate copy read back', () => run(`Boolean(${query('[data-kb-file-path="notes/imported-2.md"]')}) && !${query('[data-kb-duplicate-list]')}`));
    const contextsRoot = load('paths.ts').userContextsDir(uid);
    pass('one explicit override creates a new file and preserves the original', d2Calls.overrides === 1
      && fs.readFileSync(path.join(contextsRoot, 'notes/imported.md'), 'utf8') === duplicate.content
      && fs.readFileSync(path.join(contextsRoot, 'notes/imported-2.md'), 'utf8') === duplicate.content);

    const selectLibrary = id => run(`(() => {
      const select = ${query('[data-kb-scope]')};
      select.value = ${JSON.stringify(id)};
      select.dispatchEvent(new Event('change', { bubbles: true }));
    })()`);
    const openSharedSource = async id => {
      await waitFor('space picker has an original space', () => run(`Boolean(${query(`[data-kb-scope] option[value="${id}"]`)})`));
      if (id === sharedScopes[0]) await click(`[data-kb-workspace="${id}"]`);
      else await selectLibrary(id);
      const directory = `[data-kb-space="${id}"] .kb-file-list [data-kb-dir-path="notes"]`;
      await waitFor('space file tree', () => run(`Boolean(${query(directory)})`));
      await click(directory);
      await waitFor('space source file', () => run(`Boolean(${query('[data-kb-file-path="notes/alpha.md"]')})`));
      await click('[data-kb-file-path="notes/alpha.md"]');
    };
    holdSpacePreview = sharedScopes[0];
    await openSharedSource(sharedScopes[0]);
    await waitFor('first space preview pending', () => typeof releaseSpacePreview === 'function');
    await openSharedSource(sharedScopes[1]);
    await waitFor('second space content', () => run(`document.body.textContent.includes('Shared source ${sharedScopes[1]}')`));
    await click('[data-kb-download]');
    await waitFor('download button unlocked', () => run(`Boolean(${query('[data-kb-open-external]:not(:disabled)')})`));
    await click('[data-kb-open-external]');
    await waitFor('open in local app', () => !!calls['kb.openExternal']);
    pass('download and system open use only the selected space', ['kb.openExternal', 'kb.download'].every(channel =>
      calls[channel].spaceId === sharedScopes[1] && calls[channel].path === 'notes/alpha.md'));
    holdSpacePreview = undefined;
    releaseSpacePreview();
    await run('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
    pass('the same relative name resolves in the current space only', await run(`document.body.textContent.includes('Shared source ${sharedScopes[1]}')
      && !document.body.textContent.includes('Shared source ${sharedScopes[0]}')`));
    await click('[data-kb-workflow="qa"]');
    await ask('空间核对');
    await click(chip);
    await waitFor('same name bound to second space', () => run(`Boolean(${query(jump)})`));
    pass('the new workspace starts with empty history and its own snippet', !calls.question.history.length &&
      await run(`${query('[data-kb-excerpt]')}.textContent.includes('${sharedScopes[1]}')`));
    const workspaceFile = path.join(load('paths.ts').spaceFilesDir(uid, sharedScopes[1]), 'notes/alpha.md');
    const saved = fs.readFileSync(workspaceFile, 'utf8');
    const timestamp = fs.statSync(workspaceFile).mtime;
    fs.writeFileSync(workspaceFile, saved.replace('Shared', 'Edited'));
    fs.utimesSync(workspaceFile, timestamp, timestamp);
    await click(jump);
    await waitFor('same-length workspace rewrite rejected', () => run(`${query('[data-kb-excerpt] [role="alert"]')}?.textContent.includes('更改')`));
    fs.writeFileSync(workspaceFile, saved);
    await click('[data-kb-workflow-close]');
    await click('[data-kb-import-files]');
    await waitFor('space import claimed the actual unique name', () => importedSpacePath && run(`Boolean(${query(`[data-kb-file-path="${importedSpacePath}"]`)}) && Boolean(${query('[data-kb-action-status="success"]')})`));
    const spaceFiles = load('features/project_files.ts');
    const copied = await spaceFiles.readSpaceTextFile(uid, sharedScopes[1], importedSpacePath);
    const elsewhere = await spaceFiles.readSpaceTextFile(uid, sharedScopes[0], importedSpacePath);
    const original = await spaceFiles.readSpaceTextFile(uid, sharedScopes[1], 'notes/alpha.md');
    pass('space import preserves existing bytes and writes only in the selected space',
      copied.ok && copied.content === '# Imported into space' && !elsewhere.ok && original.content.includes(sharedScopes[1]));
    await click(`[data-kb-rename="${importedSpacePath}"]`);
    await setInput(actionInput, 'renamed.md');
    await click('[data-kb-action-confirm]');
    await waitFor('nested space rename', () => run(`Boolean(${query('[data-kb-file-path="notes/renamed.md"]')})`));
    await click('[data-kb-delete="notes/renamed.md"]');
    await click('[data-kb-action-confirm]');
    await waitFor('space delete readback', () => run(`!${query('[data-kb-file-path="notes/renamed.md"]')} && Boolean(${query('[data-kb-action-status="success"]')})`));
    await click('[data-kb-mkdir]');
    await setInput(actionInput, 'space-new');
    await click('[data-kb-action-confirm]');
    await waitFor('space mkdir readback', () => run(`Boolean(${query('[data-kb-dir-path="notes/space-new"]')})`));
    pass('space create, rename and delete use native filesystem writers', true);

    const notesRoot = load('paths.ts').userContextsDir(uid);
    fs.writeFileSync(path.join(notesRoot, 'notes', 'legacy-rich.md'), '<p><strong>Legacy formatting</strong></p><a href="https://example.org/">reference</a><a href="javascript:void(0)">invalid</a><script type="application/json">null</script>');
    await click('[data-kb-tab="notes"]');
    await waitFor('legacy note listed', () => run(`Boolean(${query('[data-kb-note="notes/legacy-rich.md"]')})`));
    await click('[data-kb-note="notes/legacy-rich.md"]');
    await waitFor('existing rich note opened', () => run(`${query('[data-kb-note-editor] strong')}?.textContent === 'Legacy formatting'`));
    pass('legacy note formatting survives with scripts removed', await run(`!${query('[data-kb-note-editor] script')}`));

    pass('rich notes keep external references and strip unsupported links', await run(`
      Array.from(document.querySelectorAll('[data-kb-note-editor] a[href]'), el => el.getAttribute('href')).join(',') === 'https://example.org/'
    `));

    const selectNoteText = selector => run(`(() => {
      const editor = ${query('[data-kb-note-editor]')};
      const range = document.createRange();
      range.selectNodeContents(editor.querySelector(${JSON.stringify(selector)}));
      window.getSelection().removeAllRanges();
      window.getSelection().addRange(range);
      editor.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
    })()`);
    await run(`(() => {
      const editor = ${query('[data-kb-note-editor]')};
      editor.innerHTML = '<p><strong style="color: rgb(128, 0, 128)">Source</strong></p><p><a href="https://example.org">Linked text</a></p><p>Again</p><p>Other</p>';
      editor.dispatchEvent(new Event('input', { bubbles: true }));
    })()`);
    await selectNoteText('strong');
    await click('[data-kb-note-painter]');
    await selectNoteText('a');
    await click('[data-kb-note-painter]');
    pass('single format painter preserves the linked text and exits', await run(
      `${query('[data-kb-note-editor] a span')}?.style.fontWeight === '700' &&
      ${query('[data-kb-note-editor] a')}?.getAttribute('href') === 'https://example.org' &&
      ${query('[data-kb-note-painter]')}?.getAttribute('aria-pressed') === 'false'`));
    await selectNoteText('strong');
    await click('[data-kb-note-painter]');
    await run(`${query('[data-kb-note-painter]')}.dispatchEvent(new MouseEvent('dblclick', { bubbles: true, detail: 2 }))`);
    for (const target of ['p:nth-child(3)', 'p:nth-child(4)']) {
      await selectNoteText(target);
      await click('[data-kb-note-painter]');
    }
    await run(`${query('[data-kb-note-editor]')}.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`);
    pass('continuous painter applies twice and Escape exits', await run(
      `[3, 4].every(n => document.querySelector('[data-kb-note-editor] p:nth-child(' + n + ') span')?.style.color === 'rgb(128, 0, 128)') &&
      ${query('[data-kb-note-painter]')}?.getAttribute('aria-pressed') === 'false'`));
    await click('[data-kb-note-save]');
    await waitFor('painted note saved', () => fs.readFileSync(path.join(notesRoot, 'notes', 'legacy-rich.md'), 'utf8').includes('rgb(128, 0, 128)'));

    await waitFor('notes actions available after saving', () => run(`Boolean(${query('[data-kb-note-create]:not(:disabled)')})`));
    await click('[data-kb-note-create]');
    await waitFor('create note dialog', () => run(`Boolean(${query('[data-kb-note-title]')})`));
    await setInput('[data-kb-note-title]', 'Fixture note');
    await click('[data-kb-note-confirm]');
    await waitFor('created note read back', () => run(`${query('[data-kb-note-editor]')}?.textContent.includes('Fixture note')`));
    await run(`(() => {
      const editor = ${query('[data-kb-note-editor]')};
      const paragraph = document.createElement('p');
      paragraph.textContent = 'Fixture edited note body';
      editor.append(paragraph);
      editor.dispatchEvent(new Event('input', { bubbles: true }));
    })()`);
    await click('[data-kb-tab="library"]');
    await waitFor('library tab restored', () => run(`Boolean(${query('[data-kb-scope]')})`));
    await click('[data-kb-tab="notes"]');
    pass('tab switching preserves the selected note and unsaved edit', await run(
      `${query('[data-kb-note-editor]')}?.textContent.includes('Fixture edited note body')`));
    await openBotModule(run, 'contacts');
    await waitFor('contacts replaces the notebook', () => run(`Boolean(${query('[data-bot-module="contacts"]')})`));
    await openBotModule(run, 'kb');
    await waitFor('return to the notebook preserves the unsaved edit', () => run(
      `${query('[data-kb-note-editor]')}?.getClientRects().length > 0 && ${query('[data-kb-note-editor]')}?.textContent.includes('Fixture edited note body')`));
    const attachmentDir = path.join(notesRoot, 'notes', 'attachments');
    fs.mkdirSync(attachmentDir, { recursive: true });
    fs.writeFileSync(path.join(attachmentDir, 'report.md'), 'existing note attachment');
    importQueue.push({ name: 'report.md', content: 'new note attachment' });
    await click('[data-kb-note-attach]');
    await waitFor('attachment links to the assigned file name', () => run(
      `Boolean(${query('[data-kb-note-editor] a[data-attach-path="notes/attachments/report-2.md"]')})`));
    pass('same-name note attachments remain separate',
      fs.readFileSync(path.join(attachmentDir, 'report.md'), 'utf8') === 'existing note attachment'
      && fs.readFileSync(path.join(attachmentDir, 'report-2.md'), 'utf8') === 'new note attachment');
    await click('[data-kb-note-ai]');
    await waitFor('same editor receives a grounded draft', () => run(
      `${query('[data-kb-note-editor]')}?.textContent.includes('Fixture grounded draft')`));
    await waitFor('draft stream closed', () => run(`!${query('[data-kb-note-save]')}.disabled`));
    await click('[data-kb-note-save]');
    const savedPath = path.join(notesRoot, 'notes', 'Fixture note.md');
    await waitFor('note edit persisted', () => fs.readFileSync(savedPath, 'utf8').includes('Fixture edited note body'));
    pass('saved note still links to its own attachment',
      fs.readFileSync(savedPath, 'utf8').includes('data-attach-path="notes/attachments/report-2.md"'));
    await waitFor('save completed', () => run(`!${query('[data-kb-note-create]')}.disabled`));
    await click('[data-kb-note-create]');
    await setInput('[data-kb-note-title]', 'Fixture note');
    await click('[data-kb-note-confirm]');
    await waitFor('same name is rejected in the dialog', () => run(
      `Boolean(${query('[data-contacts-dialog] [role="alert"]')})`));
    pass('the duplicate name leaves existing notes intact', fs.readFileSync(savedPath, 'utf8').includes('Fixture grounded draft'));
    await click('[data-kb-note-cancel]');
    await click('[data-kb-note-archive]');
    await waitFor('archive targets read', () => run(`Boolean(${query('[data-kb-note-destination]')})`));
    await run(`(() => {
      const destination = ${query('[data-kb-note-destination]')};
      destination.value = 'personal:empty';
      destination.dispatchEvent(new Event('change', { bubbles: true }));
    })()`);
    await click('[data-kb-note-confirm]');
    await waitFor('note archive read back', () => run(`!${query('[data-kb-note="notes/Fixture note.md"]')}`));
    pass('archiving moves the saved rich note to the selected library', !fs.existsSync(savedPath)
      && fs.readFileSync(path.join(notesRoot, 'empty', 'Fixture note.md'), 'utf8').includes('Fixture edited note body'));
    await click('[data-kb-note="notes/legacy-rich.md"]');
    await waitFor('delete target opened', () => run(`Boolean(${query('[data-kb-note-editor] strong')})`));
    await click('[data-kb-note-delete]');
    await click('[data-kb-note-confirm]');
    await waitFor('deleted note removed from list', () => run(`!${query('[data-kb-note="notes/legacy-rich.md"]')}`));
    pass('deleting a note uses the library delete owner', !fs.existsSync(path.join(notesRoot, 'notes', 'legacy-rich.md')));
    await click('[data-kb-tab="library"]');
    await waitFor('file view restored', () => run(`Boolean(${query('[data-kb-scope]')})`));

    window.setContentSize(1280, 800);
    await openBotModule(run, 'task', bot.agent_id);
    const [spaceA, spaceB] = sharedScopes;
    const firstSpace = `[data-bot-space-id="${spaceA}"]`;
    const otherSpace = `[data-bot-space-id="${spaceB}"]`;
    await waitFor('assistant owns both spaces', () => run(`Boolean(${query(firstSpace)} && ${query(otherSpace)})`));
    await click(firstSpace);
    await waitFor('named composer selected', () => run(`${query('[data-composer-target-space]')}?.value === '${spaceA}'`));
    await openBotModule(run, 'kb');
    const add = '[data-kb-to-assistant="notes/alpha.md"]';
    await openSharedSource(spaceB);
    await waitFor('reject a different space', () => run(`${query(add)}?.disabled === true`));
    await click(add);
    pass('other space cannot write the draft', attachments.length === 0);
    await openSharedSource(spaceA);
    await waitFor('attach to displayed workspace', () => run(`${query(add)}?.disabled === false && ${query(add)}.textContent.includes(${JSON.stringify(bot.name)})`));
    window.setContentSize(520, 720);
    await run('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
    pass('long assistant and workspace names leave all preview actions accessible in a narrow window',
      await run(`(() => {
        const header = document.querySelector('.kb-viewer-head');
        const bounds = header.getBoundingClientRect();
        return header.scrollWidth <= header.clientWidth + 1 &&
          ['to-assistant', 'viewer-toggle', 'download', 'open-external', 'viewer-close'].every(key => {
            const button = header.querySelector('[data-kb-' + key + ']');
            if (!button) return false;
            const rect = button.getBoundingClientRect();
            return rect.width > 0 && rect.left >= bounds.left - 1 && rect.right <= bounds.right + 1;
          });
      })()`));
    await capture(520, 760);
    window.setContentSize(1280, 800);
    await click(add);
    const attached = '[data-composer-attachment-id]';
    await waitFor('library file reaches composer', () => run(`Boolean(${query('main[data-bot-module="task"]')} && ${query(attached)})`));
    const copy = attachments[0];
    pass('the assistant and workspace are bound to the selected revision',
      attachments.length === 1 && copy.payload.personalDraft.assistantId === bot.agent_id
      && copy.payload.personalDraft.spaceId === spaceA && copy.payload.spaceId === spaceA
      && copy.info.revision === require('node:crypto').createHash('sha256').update('# Shared source ' + spaceA + '\n').digest('hex')
      && await run(`${query(attached)}.dataset.composerAttachmentId === ${JSON.stringify(copy.info.attachmentId)}`));
    await click(otherSpace);
    await waitFor('other draft stays empty', () => run(`${query('[data-composer-target-space]')}?.value === '${spaceB}' && !${query(attached)}`));
    await click(firstSpace);
    await waitFor('original workspace attachment restored', () => run(`${query(attached)}?.dataset.composerAttachmentId === ${JSON.stringify(copy.info.attachmentId)}`));
    await openBotModule(run, 'kb');
    await waitFor('return to library', () => run(`Boolean(${query('[data-kb-scope]')})`));
    await selectLibrary('');
    const personalDirectory = '.kb-file-list [data-kb-dir-path="notes"]';
    await waitFor('personal library for the active assistant', () => run(`Boolean(${query(personalDirectory)}) && !${query('[data-kb-space]')}?.dataset.kbSpace`));
    await click(personalDirectory);
    await waitFor('personal source row', () => run(`Boolean(${query('[data-kb-file-path="notes/alpha.md"]')})`));
    await click('[data-kb-file-path="notes/alpha.md"]');
    await waitFor('personal library handoff', () => run(`${query(add)}?.disabled === false`));
    await click(add);
    await waitFor('same name files remain distinct', () => run(`document.querySelectorAll('${attached}').length === 2`));
    pass('personal source retains the workspace and never overwrites the other file', attachments.length === 2
      && attachments[1].channel === 'contexts.attachToDraft' && attachments[1].payload.personalDraft.spaceId === spaceA
      && attachments[1].info.attachmentId !== copy.info.attachmentId && attachments[1].info.revision !== copy.info.revision);
    await openBotModule(run, 'kb');
    await waitFor('library restored after second handoff', () => run(`Boolean(${query('[data-kb-scope]')})`));
    const streamCountBeforeLeave = calls.streams;
    await openBotModule(run, 'contacts');
    await waitFor('file browser unmounted and knowledge base is hidden', () => run(
      `!${query('[data-kb-space]')} && !${query('[data-kb]')}?.getClientRects().length`));
    pass('leaving KB cancels the original event stream', calls.canceled > 0 && calls.streams >= streamCountBeforeLeave);

    // Re-enter and switch account; the old stream must not be reused.
    await openBotModule(run, 'kb');
    await waitFor('kb reentered', () => run(`Boolean(${query('[data-kb]')})`));
    load('features/users.ts').activateUser('react-kb-other');
    window.webContents.send('hub-account:login-result', { result: 'success' });
    await waitFor('account reset', () => run(`!${query('[data-kb]')}`));
    pass('account switch clears the KB view before stale events', true);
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
