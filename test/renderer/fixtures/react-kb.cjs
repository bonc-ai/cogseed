const { chooseBotSpace, openBotModule } = require('./bot-workbench-nav.cjs');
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
const meetingText = '# 会议纪要\n\n' + meetingPassage.replace('为 ', '为\r\n\r\n\r\n') + '结尾。\n\ncoxy budget。';
const meetingFile = () => path.join(load('paths.ts').userContextsDir(uid), meetingPath);
let bot;
const attachments = [];
const tables = Object.fromEntries(['zh', 'en'].map(lang => [lang,
  JSON.parse(fs.readFileSync(path.join(root, `src/renderer/locales/${lang}.json`), 'utf8'))]));
const calls = { tree: 0, status: 0, open: [], streams: 0, canceled: 0, forbidden: [], quizExport: [], mindmapExport: [], transcript: {}, meeting: {}, writes: [], discover: [] };
let discoverRequest = 0;
let holdDiscoverRefresh = false;
let releaseDiscoverRefresh;
const discoverView = {
  featured: [{
    id: 'fixture-featured', origin: 'official', title: 'Fixture featured pack',
    description: 'Featured-only acceptance content.', publisher: 'Fixture publisher',
    category: 'Fixture category', tags: ['fixture'], sourceCount: 3,
    updatedAt: '2026-12-24T00:00:00.000Z', version: '1', saved: false,
    imported: false, updateAvailable: false, importable: true,
  }],
  public: [{
    id: 'fixture-public', origin: 'published', title: 'Fixture public library',
    description: 'Public-only acceptance content.', publisher: 'Fixture source',
    category: 'Fixture public', tags: [], sourceCount: 5,
    updatedAt: '2026-12-24T01:00:00.000Z', saved: false, imported: false,
    updateAvailable: false, importable: false,
    url: 'https://example.invalid/fixture/private-library',
  }],
  sources: [
    {
      id: 'official', provider: 'official', title: 'Official packages',
      description: 'Official source overview.', scopeLabel: '1 package',
      ownerLabel: 'Fixture owner', authorization: 'active', syncState: 'ready',
      sourceCount: 3, updatedAt: '2026-12-24T00:00:00.000Z', documents: [],
    },
    {
      id: 'feishu', provider: 'feishu', title: 'Feishu Wiki',
      description: 'Connected source overview.', scopeLabel: '2 documents',
      ownerLabel: 'Fixture owner', authorization: 'active', syncState: 'ready',
      sourceCount: 2, configured: true,
      documents: [{ title: 'Fixture wiki document', path: 'notes/alpha.md', importedAt: '2026-12-24T02:00:00.000Z' }],
    },
    {
      id: 'team-space', provider: 'team_space', title: 'Team spaces',
      description: 'Team source overview.', scopeLabel: '1 space',
      ownerLabel: 'Fixture owner', authorization: 'active', syncState: 'ready',
      sourceCount: 5, documents: [],
    },
  ],
};
let treeFailOnce = true;
let statusFailOnce = true;
const d2Calls = { mkdir: [], rename: [], delete: [], imports: 0, folders: 0, overrides: 0 };
const spaceCreates = [];
const spaceUpdates = [];
const spaceDeletes = [];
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
const fixtureMindmaps = new Map();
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
  const glossary = load('features/transcript_glossary.ts');
  glossary.upsertEntry(uid, { wrong: 'coxy', correct: 'CogSeed', kind: 'product', riskLevel: 'low', source: 'manual' });
  glossary.upsertEntry(uid, { wrong: 'budget', correct: '预算', kind: 'term', riskLevel: 'high', source: 'manual' });
  const assetNow = new Date().toISOString();
  const assetId = 'aa_fixture_asset_001';
  await load('features/cognition/store.ts').writeRecallJsonRecord(uid, 'ability-assets', assetId, {
    schemaVersion: 2, ownerId: uid, id: assetId, candidateId: 'cand_fixture_asset', reviewDecisionId: 'rd_fixture_asset01',
    type: 'fact', title: 'Fixture budget decision', statement: 'Fixture statement metadata only',
    evidenceRefs: [], origin: 'manual', scope: 'general', status: 'active',
    lifecycleStatus: 'user_confirmed_unverified', maturity: 'bud', version: '1', createdAt: assetNow, updatedAt: assetNow,
  });
  globalThis.__kbFixtureAssetId = assetId;
  await load('ipc/meeting.ts').invokeHandlers['meeting.assets.attach']({ docId: meetingPath, assetId, via: 'attach' }, { userId: uid });
  const dir = paths.userContextsDir(uid);
  fs.mkdirSync(path.join(dir, 'notes'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'empty'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'parity-transfer', 'batch-dir'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'migration-source'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'migration-target'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'migration-source', 'unique.md'), 'Migration unique source.\n');
  fs.writeFileSync(path.join(dir, 'parity-transfer', 'batch-dir', 'nested.md'), 'Nested batch source.\n');
  fs.writeFileSync(path.join(dir, 'notes', 'alpha.md'), '# Alpha\n\nSynthetic personal library source.\n');
  fs.writeFileSync(path.join(dir, 'notes', 'same.md'), '# Same name\n\nSecond synthetic file.\n');
  fs.writeFileSync(path.join(dir, 'beta.txt'), 'Beta synthetic file.\n');
  fs.writeFileSync(path.join(dir, 'parity-transfer', 'transfer-conflict.md'), 'Personal transfer source.\n');
  fs.writeFileSync(path.join(dir, 'parity-transfer', 'transfer-broken.md'), 'Partial transfer failure.\n');
  fs.writeFileSync(path.join(dir, 'parity-transfer', 'batch-alpha.md'), 'Batch alpha.\n');
  fs.writeFileSync(path.join(dir, 'parity-transfer', 'batch-fail.md'), 'Batch failure marker.\n');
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
  fs.mkdirSync(path.join(fixtureLibrary, 'empty'));
  fs.mkdirSync(path.join(fixtureLibrary, 'group', 'nested'), { recursive: true });
  fs.writeFileSync(path.join(fixtureLibrary, 'group', 'First.md'), 'Parent');
  fs.writeFileSync(path.join(fixtureLibrary, 'group', 'nested', 'First.md'), 'Nested');
  fs.mkdirSync(path.join(fixtureLibrary, 'more'));
  for (let i = 0; i < 8; i++) fs.writeFileSync(path.join(fixtureLibrary, 'more', i + '.md'), 'Extra');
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
  if (request.channel === 'kbqa.agentStream') {
    if (request.payload.dir) {
      calls.question = request.payload;
      const file = request.payload.space_id ? 'notes/alpha.md' : meetingPath;
      const spaceId = request.payload.space_id;
      const meta = fs.statSync(spaceId ? path.join(load('paths.ts').spaceFilesDir(uid, spaceId), file) : meetingFile());
      const ref = { source: 'kb', citation: file + '#chunk 0', title: path.basename(file), statement: spaceId ? 'Shared source ' + spaceId : meetingPassage + '…', kind: 'kb-chunk',
        path: file, chunkIdx: 0, scope: spaceId ? 'space' : 'global', ...(spaceId ? { spaceId } : {}),
        version: { bytes: meta.size, mtime: meta.mtimeMs / 1000 } };
      event.sender.send(channel, { type: 'event', event: { stream: 'cognition_context', data: { kb_chunks: 1, ontology_records: 2, kstar_assets: 3 } } });
      const anchor = file + '#chunk 0';
      const text = '**核对** `' + anchor + '`。';
      if (request.payload.question === '无引用') {
        event.sender.send(channel, { type: 'event', event: { stream: 'answer_citations', data: { counts: { kb: 0 }, sources: [] } } });
        event.sender.send(channel, { type: 'final', text: 'unrenderable' });
      } else {
        event.sender.send(channel, { type: 'event', event: { stream: 'answer_citations', data: { counts: { kb: 1 }, sources: [ref] } } });
        event.sender.send(channel, { type: 'delta', text: text.slice(0, 6) });
        event.sender.send(channel, { type: 'final', text });
      }
    } else event.sender.send(channel, { type: 'event', event: { stream: 'answer_citations', data: { counts: { kb: 0 }, sources: [] } } });
    event.sender.send(channel, { type: 'done' });
    return;
  }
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
  if (channel === 'hub-account.preferenceKey') return { ok: true, key: 'fixture-account' };
  if (event.sender !== window?.webContents) throw new Error('unexpected sender');
  if (load('features/users.ts').getActiveUserId() !== uid) {
    if (channel === 'personal_bot.list_bots') return { ok: true, bots: [], hidden_agent_ids: [] };
    return { ok: false, error: 'Fixture account changed' };
  }
  if (channel === 'eduseed.bot.status') return { ok: true, status: { installed: true, enabled: true,
    hubSignedIn: false, state: 'ready', role: null, platformUrl: '', assistantIds: [bot.agent_id] } };
  if (channel === 'personal_bot.list_bots') return { ok: true, bots: [{ agent_id: bot.agent_id, name: bot.name, description: '', enabled: true }], hidden_agent_ids: [] };
  if (channel === 'personal_bot.workspaces_list' || channel === 'personal_bot.remember_assistant') {
    return { ok: true, ...await load('ipc/personal-bot.ts').invokeHandlers[channel](payload, { userId: uid }) };
  }
  if (channel === 'personal_bot.thread_tasks') return { ok: true, tasks: [] };
  if (channel === 'personal_bot.thread_page') {
    // Each branch contains 17 nodes. Exercise the exact archive boundary and a larger history reply.
    const items = [7, 10].map(count => {
      const key = 'study-' + count;
      const branch = { label: 'Group', points: Array(2).fill({ label: 'Topic', points: Array(7).fill('Fact') }) };
      return { key, kind: 'message', timestamp: '2026-12-10T10:00:00.000Z',
        origin: { conversationId: 'study-chat', assistantId: payload.assistantId, spaceId: null,
          spaceScope: 'explicit', sourceId: key },
        message: { id: key, from: payload.assistantId, text: JSON.stringify({
          kind: 'study-map', title: key, branches: Array(count).fill(branch),
        }) } };
    });
    return { ok: true, items, nextCursor: null };
  }
  if (channel === 'personal_bot.thread_pin') {
    calls.studyRequests ??= [];
    calls.studyRequests.push(payload);
    throw new Error('fixture-study-rejection');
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
  if (channel === 'spaces.create') {
    const result = await load('features/spaces.ts').createSpace(uid, {
      name: payload.name, shared: true, description: payload.description, cover: payload.cover,
    });
    if (!result.ok) throw new Error(result.error);
    spaceCreates.push({ ...payload, space_id: result.space.space_id });
    return { space: result.space };
  }
  if (channel === 'spaces.update') {
    const result = await load('features/spaces.ts').updateSpace(uid, payload.spaceId, { name: payload.name });
    if (!result.ok) throw new Error(result.error);
    spaceUpdates.push({ ...payload, space_id: result.space.space_id });
    return { space: result.space };
  }
  if (channel === 'spaces.delete') {
    const result = await load('features/spaces.ts').deleteSpace(uid, payload.spaceId);
    if (!result.ok) throw new Error(result.error);
    spaceDeletes.push(payload.spaceId);
    return { ok: true };
  }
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
    const rawSummary = indexer.statusSummary(uid, payload.spaceId);
    return { ok: true,
      summary: {
        total: Number(rawSummary.total || 0), ready: Number(rawSummary.ready || 0),
        processing: Number(rawSummary.processing || 0), pending: Number(rawSummary.pending || 0),
        failed: Number(rawSummary.failed || 0),
      },
      files: indexer.listFiles(uid, payload.spaceId).filter(row => row.rel_path).map(row => ({
        path: String(row.rel_path),
        ...(row.kind ? { kind: String(row.kind) } : {}),
        ...(row.status ? { status: String(row.status) } : {}),
        chunks: Number(row.chunks || 0), bytes: Number(row.bytes || 0), mtime: Number(row.mtime || 0),
        ...(row.error ? { error: String(row.error) } : {}),
      })) };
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
  if (channel === 'kb.importWebUrl') {
    calls.webImport = payload;
    const target = payload.spaceId
      ? path.join(load('paths.ts').spaceFilesDir(uid, payload.spaceId), String(payload.dir || ''), String(payload.fileName || 'web-page.md'))
      : path.join(load('paths.ts').userContextsDir(uid), String(payload.dir || ''), String(payload.fileName || 'web-page.md'));
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, '# Fixture web page\n');
    return { ok: true, fileName: String(payload.fileName || 'web-page.md') };
  }
  if (channel === 'library.transfer') {
    calls.transfers = (calls.transfers || 0) + 1;
    const result = await load('features/library_transfer.ts').transferLibraryEntries(uid, payload);
    if (Array.isArray(payload?.paths) && payload.paths.includes('parity-transfer/transfer-broken.md')) {
      const row = result.results?.find(item => item.source.endsWith('transfer-broken.md'));
      if (row?.ok) { row.ok = false; row.error = 'not_found'; result.succeeded -= 1; result.failed += 1; }
    }
    return { ok: true, ...result };
  }
  if (channel === 'kb.migrateLib') {
    calls.migration = payload;
    const migrated = await load('features/library_transfer.ts').migratePersonalLibrary(uid, payload.from, payload.to);
    calls.reconciled = true;
    return { ...migrated, reconcile: { enqueuedUpsert: 0, enqueuedDelete: 0, unchanged: 1 } };
  }
  if (channel === 'kb.batchDelete') {
    calls.batchDelete = (calls.batchDelete || 0) + 1;
    if (Array.isArray(payload?.items)) {
      const failing = payload.items.find(item => item.path === 'parity-transfer/batch-fail.md');
      if (failing) fs.rmSync(path.join(load('paths.ts').userContextsDir(uid), failing.path), { force: true });
    }
    const receipt = await load('features/kb_batch.ts').deleteKbEntries(uid, payload.scope, payload.spaceId, payload.items);
    const forcedFailure = Array.isArray(payload?.items) && payload.items.find(item => item.path === 'parity-transfer/batch-fail.md');
    if (forcedFailure) {
      const row = receipt.results.find(item => item.path === 'parity-transfer/batch-fail.md');
      if (row?.ok) { row.ok = false; row.error = 'not_found'; receipt.succeeded -= 1; receipt.failed += 1; receipt.recycled -= 1; }
    }
    if (receipt.succeeded) calls.reconciled = true;
    return receipt;
  }
  if (channel === 'kb.reconcile') {
    calls.reconciled = true;
    return { result: { enqueuedUpsert: 0, enqueuedDelete: 0, unchanged: 1 } };
  }
  if (channel === 'kb.download' || channel === 'kb.openExternal') {
    calls[channel] = payload;
    return { ok: true, canceled: true };
  }
  if (channel === 'auth.listEntries') {
    return { entries: [{ provider: 'fixture', providerLabel: 'Fixture', model: 'kb-agent', modelName: 'Fixture KB Agent', modelAvailable: true }] };
  }
  if (channel === 'kbqa.attachPick') {
    return { files: [{ name: 'fixture.md', path: '/tmp/fixture.md', size: 32 }] };
  }
  if (channel === 'kbqa.sessions.list') {
    const scope = payload.scope;
    const dir = load('paths.ts').userCloudDir ? load('paths.ts').userCloudDir(uid) : path.join(load('paths.ts').userRoot(uid), 'cloud');
    const sessions = [];
    try {
      for (const name of fs.readdirSync(path.join(dir, 'kb_qa_sessions'), { withFileTypes: true })) {
        if (!name.isFile() || !name.name.endsWith('.json')) continue;
        try {
          const session = JSON.parse(fs.readFileSync(path.join(dir, 'kb_qa_sessions', name.name), 'utf8'));
          if (session.scope?.kind === scope.kind && (session.scope.spaceId || null) === (scope.spaceId || null) && (session.scope.dir || null) === (scope.dir || null)) {
            sessions.push({ ...session, messageCount: session.messages?.length || 0 });
          }
        } catch { /* one malformed transcript must not hide history */ }
      }
    } catch { /* first use has no history */ }
    return { ok: true, sessions };
  }
  if (channel === 'kbqa.sessions.create') {
    const id = 'fixture-' + Date.now().toString(36);
    const now = new Date().toISOString();
    const session = { schemaVersion: 1, id, title: payload.title || now.slice(0, 16).replace('T', ' '),
      scope: payload.scope, createdAt: now, updatedAt: now, messages: [] };
    const cloud = load('paths.ts').userCloudDir ? load('paths.ts').userCloudDir(uid) : path.join(load('paths.ts').userRoot(uid), 'cloud');
    fs.mkdirSync(path.join(cloud, 'kb_qa_sessions'), { recursive: true });
    fs.writeFileSync(path.join(cloud, 'kb_qa_sessions', id + '.json'), JSON.stringify(session));
    return { ok: true, session };
  }
  if (channel === 'kbqa.sessions.get' || channel === 'kbqa.sessions.rename' || channel === 'kbqa.sessions.clearMessages' || channel === 'kbqa.sessions.appendExchange') {
    const cloud = load('paths.ts').userCloudDir ? load('paths.ts').userCloudDir(uid) : path.join(load('paths.ts').userRoot(uid), 'cloud');
    const file = path.join(cloud, 'kb_qa_sessions', payload.id + '.json');
    if (!fs.existsSync(file)) return { ok: true, session: null };
    const session = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (channel === 'kbqa.sessions.rename') session.title = payload.title;
    if (channel === 'kbqa.sessions.clearMessages') session.messages = [];
    if (channel === 'kbqa.sessions.appendExchange') session.messages.push(
      { id: 'fixture-user', role: 'user', content: payload.question, at: new Date().toISOString(), attachments: payload.questionAttachments },
      { id: 'fixture-answer', role: 'assistant', content: payload.answer, at: new Date().toISOString(), citations: payload.citations });
    session.updatedAt = new Date().toISOString();
    fs.writeFileSync(file, JSON.stringify(session));
    return { ok: true, session };
  }
  if (channel === 'kbqa.sessions.delete') {
    const cloud = load('paths.ts').userCloudDir ? load('paths.ts').userCloudDir(uid) : path.join(load('paths.ts').userRoot(uid), 'cloud');
    const file = path.join(cloud, 'kb_qa_sessions', payload.id + '.json');
    const deleted = fs.existsSync(file);
    if (deleted) fs.unlinkSync(file);
    return { ok: true, deleted };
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
        { type: 'single', question: 'Which option?', options: ['First', 'Second'], answer: 'First', explain: 'Verified explanation', source: '产品调研/访谈记录/会议纪要.md' },
      ] }), error: '' }),
    });
  }
  if (channel === 'kb.quiz.hint') {
    return payload.level === 2
      ? { level: 2, snippet: '访谈确认的预算', covered: true, source: 'material' }
      : { hint: 'Read the interview budget paragraph.', covered: true, source: 'generated' };
  }
  if (channel === 'kb.quiz.feedback') return { ok: true };
  if (channel === 'kb.quiz.exportMarkdown' || channel === 'kb.quiz.exportPdf') {
    calls.quizExport.push(channel);
    return { ok: true, filePath: '/tmp/fixture.' + (channel.endsWith('Pdf') ? 'pdf' : 'md') };
  }
  if (channel === 'kb.mindmap.save') { fixtureMindmaps.set(payload.key, { root: payload.root, savedAt: Date.now() }); return { ok: true, savedAt: fixtureMindmaps.get(payload.key).savedAt }; }
  if (channel === 'kb.mindmap.list') return { ok: true, items: Array.from(fixtureMindmaps, ([key, value]) => ({ key, savedAt: value.savedAt })).sort((a,b)=>b.savedAt-a.savedAt) };
  if (channel === 'kb.mindmap.load') { const hit=fixtureMindmaps.get(payload.key); return { ok: !!hit, root: hit?.root || null }; }
  if (channel === 'kb.mindmap.delete') return { ok: true, deleted: fixtureMindmaps.delete(payload.key) };
  if (channel === 'kb.mindmap.popout' || channel === 'kb.mindmap.exportPdf') {
    calls.mindmapExport.push(channel);
    return { ok: true, ...(channel.endsWith('Pdf') ? { filePath: '/tmp/fixture.pdf' } : {}) };
  }
  if (channel === 'kb.mindmap') {
    return load('features/kb_mindmap.ts').kbMindmap(uid, payload, {
      complete: async request => {
        calls.mindmapPrompt = request.message;
        return { ok: true, text: '{"root":{"label":"Fixture map","children":[{"label":"Fixture branch","children":[{"label":"Fixture leaf","children":[]}]}]}}', error: '' };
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
  if (channel.startsWith('transcript.') || channel === 'library.writeText') {
    calls.transcript[channel] = (calls.transcript[channel] || 0) + 1;
    if (channel === 'library.writeText') {
      calls.writes.push(payload);
      return load('ipc/index.ts')._libraryWriteHandlersForTest[channel](payload, { userId: uid });
    }
    return load('ipc/transcript.ts').invokeHandlers[channel](payload, { userId: uid });
  }
  if (channel.startsWith('meeting.')) {
    calls.meeting[channel] = (calls.meeting[channel] || 0) + 1;
    return load('ipc/meeting.ts').invokeHandlers[channel](payload, { userId: uid });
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
  if (channel === 'recycle.list') return { batches: await load('features/recycle_bin.ts').listRecycleBatches(uid) };
  if (channel === 'recycle.restore') {
    const result = await load('features/recycle_bin.ts').restoreRecycleBatch(uid, payload.id);
    return { ok: true, restored: result.restored_paths.length + result.skipped_paths.length,
      skipped_paths: result.skipped_paths, failed_paths: result.failed_paths };
  }
  if (channel === 'contexts.delete') {
    const target = String(payload?.path || '');
    d2Calls.delete.push(target);
    const batch = await load('features/recycle_bin.ts').createAppRecycleBatchForCloudEntry(
      uid, `cloud/contexts/${target}`, 'context', { strict: true, targetPath: `cloud/contexts/${target}` },
    );
    if (!batch) return { ok: false, error: 'recycle_failed' };
    return { ok: true, ...(await load('features/contexts.ts').deleteContextTargetForUser(uid, target)) };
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
  if (channel === 'kb.discover.list') {
    calls.discover.push(Date.now());
    const seq = ++discoverRequest;
    if (holdDiscoverRefresh && !releaseDiscoverRefresh) {
      await new Promise(resolve => {
        releaseDiscoverRefresh = () => {
          releaseDiscoverRefresh = undefined;
          resolve();
        };
      });
    }
    // A refresh response intentionally contains stale, source-only data. The UI must
    // discard it if the user changed tabs while the request was in flight.
    const payload = seq === 1 ? discoverView : {
      featured: [], public: [], sources: [discoverView.sources[1]],
    };
    return { ok: true, ...payload };
  }
  if (channel === 'auth.openExternal') {
    calls.openExternal = payload?.url;
    return { ok: true };
  }
  if (channel === 'kb.discover.subscription.set') {
    const saved = payload?.saved === true;
    for (const item of [...discoverView.featured, ...discoverView.public]) {
      if (item.id === payload?.itemId) item.saved = saved;
    }
    return { ok: true, saved };
  }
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
      space: document.querySelector('[data-kb-space]')?.dataset.kbSpace,
      scope: document.querySelector('[data-kb-scope]')?.value,
      workspaceControls: Array.from(document.querySelectorAll('[data-kb-workspace]'), el => ({ id: el.dataset.kbWorkspace, disabled: el.disabled, rects: el.getClientRects().length, width: el.getBoundingClientRect().width, hidden: el.closest('[hidden]')?.getAttribute('hidden'), treeHidden: el.closest('[data-kb-tree]')?.getClientRects().length })),
      dialog: document.querySelector('dialog[open]')?.innerText,
      sort: (() => { const menu=document.querySelector('[data-kb-sort-menu]'); return { hidden: menu?.hidden, expanded: document.querySelector('[data-kb-sort]')?.getAttribute('aria-expanded') }; })(),
      profileCards: Array.from(document.querySelectorAll('[data-kb-profile-card]'), el => ({ title: el.dataset.kbProfileCard, text: el.textContent, img: el.querySelector('img')?.getAttribute('src')?.slice(0, 24) })),
      alerts: Array.from(document.querySelectorAll('[role="alert"]'), el => el.textContent),

    })`);
    throw new Error(`${label} did not settle: ${JSON.stringify(state)}`);
  };
  const query = selector => `document.querySelector(${JSON.stringify(selector)})`;
  const click = selector => run(`${query(selector)}.click()`);
  const clickAt = async selector => {
    const rect = await run(`(() => { const r=${query(selector)}.getBoundingClientRect(); return { x:r.x+r.width/2,y:r.y+r.height/2 }; })()`);
    window.webContents.sendInputEvent({ type: 'mouseDown', x: Math.round(rect.x), y: Math.round(rect.y), button: 'left', clickCount: 1 });
    await new Promise(resolve => setTimeout(resolve, 20));
    window.webContents.sendInputEvent({ type: 'mouseUp', x: Math.round(rect.x), y: Math.round(rect.y), button: 'left', clickCount: 1 });
    await new Promise(resolve => setTimeout(resolve, 20));
  };
  const contextClick = selector => run(`${query(selector)}.dispatchEvent(new MouseEvent('contextmenu', {
    bubbles: true, cancelable: true, clientX: 80, clientY: 80,
  }))`);
  const setInput = async (selector, value) => run(`(() => {
    const input = ${query(selector)};
    const proto = input instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, 'value').set.call(input, ${JSON.stringify(value)});
    input.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  const report = { failed: [], passes: [], calls };
  const importViaMenu = async (action, waitLabel, condition) => {
    await click('[data-kb-content-import]');
    await waitFor('import menu', () => run(`Boolean(${query('[data-kb-import-menu]:not([hidden])')})`));
    await click(action);
    if (waitLabel) await waitFor(waitLabel, condition);
  };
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
    // The new home opens Main Bot. Graph review belongs to the education assistant.
    await waitFor('education assistant', () => run(`Boolean(${query('[data-assistant-shell-id="' + bot.agent_id + '"]')})`));
    await openBotModule(run, 'task', bot.agent_id);
    await waitFor('history study cards', () => run("document.querySelectorAll('[data-study-open]').length === 2"));
    for (const [count, width] of [[7, 1280], [10, 760]]) {
      window.setContentSize(width, 800);
      await run(`Array.from(document.querySelectorAll('.study-card')).find(card =>
        card.querySelector('strong').textContent === 'study-${count}').querySelector('[data-study-open]').click()`);
      await waitFor('folded study map', () => run(`document.querySelectorAll('[data-kb-mindmap-editor] [data-mindmap-node]').length === ${count + 1}`));
      pass('archive controls for ' + count + ' branches', await run(`(() => {
        const editor = document.querySelector('[data-kb-mindmap-editor]');
        const message = editor.querySelector('[data-kb-mindmap-preview][role=status]')?.textContent;
        return editor.querySelector('[data-kb-mindmap-save]').disabled === ${count === 10}
          && (${count === 10} ? message?.includes('171') && message.includes('120') : !message)
          && Boolean(editor.querySelector('[data-kb-mindmap-dirty]')) === ${count === 7}
          && editor.scrollWidth <= editor.clientWidth + 1;
      })()`));
      if (count === 10) {
        await run("Array.from(document.querySelectorAll('[data-kb-mindmap-editor] button')).find(b => b.textContent.trim() === '全部展开').click()");
        await waitFor('all 171 nodes preserved', () => run("document.querySelectorAll('[data-kb-mindmap-editor] [data-mindmap-node]').length === 171"));
      }
      await click('[data-kb-mindmap-editor] [data-kb-workflow-close]');
      await waitFor('study dialog closed', () => run("!document.querySelector('[data-kb-mindmap-editor]')"));
    }
    window.setContentSize(1280, 800);
    await openBotModule(run, 'kb');
    await waitFor('kb page', () => run(`Boolean(${query('[data-kb]')})`));
    pass('knowledge base is named without a lone tab', await run(`
      !document.querySelector('.kb-tabs') && document.querySelector('#kb-panel-library')?.getAttribute('aria-label') === '知识库'`));
    pass('sidebar toggle sits beside the list heading', await run(`(() => {
      const head = document.querySelector('.kb-tree-head');
      const heading = head?.querySelector('h2');
      const toggle = document.querySelector('[data-kb-toggle-sidebar]');
      const breadcrumb = document.querySelector('.kb-breadcrumb');
      if (!head || !heading || !toggle || !breadcrumb || breadcrumb.contains(toggle)) return false;
      const headingRect = heading.getBoundingClientRect();
      const toggleRect = toggle.getBoundingClientRect();
      const headRect = head.getBoundingClientRect();
      const headingCenter = (headingRect.top + headingRect.bottom) / 2;
      const toggleCenter = (toggleRect.top + toggleRect.bottom) / 2;
      return !document.querySelector('[data-kb-root]')
        && Math.abs(headingCenter - toggleCenter) < 2
        && toggleRect.left > headingRect.right
        && toggleRect.right <= headRect.right + 1;
    })()`));
    await waitFor('tree failure is independent', () => run(`Boolean(${query('[data-kb-tree-status="error"]')})`));
    pass('tree failure has a retry', await run(`Boolean(${query('[data-kb-retry]')})`));
    await click('[data-kb-retry]');
    await waitFor('status failure is independent', () => run(`Boolean(${query('[data-kb-status="error"]')})`));
    pass('status failure has a retry', await run(`Boolean(${query('[data-kb-status-retry]')})`));
    await click('[data-kb-status-retry]');
    await waitFor('kb tree', () => run(`Boolean(${query('[data-kb-tree] [data-kb-dir-path="notes"]')})`));
    pass('directory footer stays inside the settings viewport', await run(`(() => {
      const area = document.querySelector('.desktop-settings-area');
      const footer = document.querySelector('.kb-tree-footer');
      return footer && area && footer.getBoundingClientRect().bottom <= area.getBoundingClientRect().bottom + 1;
    })()`));
    await capture(1280, 800);
    await click('[data-kb-toggle-sidebar]');
    await waitFor('directory hidden', () => run(`!(${query('[data-kb-tree]')})`));
    await click('[data-kb-library-expand]');
    await waitFor('directory restored', () => run(`${query('[data-kb-tree]')}.getClientRects().length > 0`));
    await click('[data-kb-file-path="示例图.png"]');
    await waitFor('image decoded through the knowledge file protocol', () => run(`${query('[data-kb-viewer] img')}?.naturalWidth === 1`));
    await click('[data-kb-viewer-close]');
    await click('#kb-select-visible');
    await waitFor('select all checks visible root rows', () => run(`document.querySelectorAll('[data-kb-batch-choice] input:checked').length === document.querySelectorAll('[data-kb-batch-choice]').length && !!document.querySelector('[data-kb-batch-cancel]')`));
    await click('[data-kb-batch-cancel]');
    await setInput('[data-kb-library-search]', '访谈');
    await waitFor('folders filtered recursively', () => run(`!${query('[data-kb-tree] [data-kb-dir-path="notes"]')} &&
      ${query('[data-kb-tree] [data-kb-dir-path="产品调研/访谈记录"]')}?.getClientRects().length > 0`));
    await setInput('[data-kb-library-search]', '');
    await waitFor('tree filter cleared', () => run(`Boolean(${query('[data-kb-tree] [data-kb-dir-path="notes"]')})`));
    pass('external group and root row are absent', await run(`
      !document.querySelector('[data-kb-create-external], [data-kb-dir-path="external"], [data-kb-external]')`));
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
      !!${query('[data-kb-file-path="示例图.png"]')}`));
    await treeKey('ArrowLeft');
    await waitFor('focus returns to parent', () => run(`document.activeElement === ${query(research)}`));
    await treeKey('ArrowLeft');
    await waitFor('folder collapsed', () => run(`${query(research)}.getAttribute('aria-expanded') === 'false'`));
    await treeKey('Enter');
    await waitFor('research library', () => run(`${query('[data-kb-profile-card]')}?.textContent.includes('用户访谈')`));

    const selectField = (id, value) => run(`(() => {
      const select = document.getElementById(${JSON.stringify(id)});
      select.value = ${JSON.stringify(value)};
      select.dispatchEvent(new Event('change', { bubbles: true }));
    })()`);
    const selectSort = async value => {
      await click('[data-kb-sort]');
      await waitFor('sort menu', () => run(`!${query('[data-kb-sort-menu]')}?.hidden`));
      await click(`[data-kb-sort-option="${value}"]`);
    };
    await selectSort('type');
    await waitFor('file type order', () => run(`Array.from(document.querySelectorAll('.kb-extension'), cell => cell.textContent).join(',') === 'DOCX,MD,PDF,XLSX'`));
    await selectSort('name');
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
    // A frame URL is committed before the sandbox has painted its searchable text.
    await waitFor('Office preview body rendered', () => new Promise(resolve => {
      const found = (_event, result) => {
        if (result.requestId !== requestId || !result.finalUpdate) return;
        window.webContents.off('found-in-page', found);
        window.webContents.stopFindInPage('clearSelection');
        resolve(result.matches > 0);
      };
      window.webContents.on('found-in-page', found);
      const requestId = window.webContents.findInPage('Office preview');
    }));
    pass('Office body is visible in a script-free preview', true);
    await click('[data-kb-viewer-close]');
    pass('two panes without an independent question composer', await run(
      `!document.querySelector('[data-kb-assistant-dock], [data-kb-qa-panel]') &&
      document.querySelector('[data-library-action="quiz"]').disabled`));
    await click('.kb-file-list [data-kb-dir-path="产品调研/访谈记录"]');
    await waitFor('meeting row',()=>run(`Boolean(${query('[data-kb-file-path="' + meetingPath + '"]')})`));
    await click('[data-kb-file-path="' + meetingPath + '"]');
    // Task 7: real transcript correction, glossary and meeting-reference paths.
    await waitFor('transcript correction panel', () => run(`Boolean(${query('[data-kb-transcript-correction]')})`));
    await click('[data-kb-correction-scan]');
    await waitFor('real scan candidates', () => run(`document.querySelectorAll('[data-kb-correction-row]').length >= 2`));
    pass('high-risk correction starts unselected', await run(`(() => {
      const row = document.querySelector('[data-kb-correction-row][data-risk="high"]');
      return row?.dataset.kbCorrectionRow?.startsWith('g_') && row.querySelector('input[type=checkbox]')?.checked === false;
    })()`));
    pass('low-risk correction is preselected', await run(`(() => {
      const row = document.querySelector('[data-kb-correction-row][data-risk="low"]');
      return row?.querySelector('input[type=checkbox]')?.checked === true;
    })()`));
    pass('meeting sections load independently', await run(`Array.from(document.querySelectorAll('[data-kb-meeting-section]')).map(el => el.dataset.kbMeetingSection).join(',') === 'assets,conclusions,drafts,related,receipts'`));
    await waitFor('asset reference read back through meeting.assets.list', () => run(`Boolean(${query('[data-kb-asset-ref="aa_fixture_asset_001"]')})`));
    pass('asset reference preserves frozen version metadata', await run(`(() => {
      const ref = ${query('[data-kb-asset-ref="aa_fixture_asset_001"]')};
      return ref?.textContent.includes('Fixture budget decision') && ref.textContent.includes('冻结版 1');
    })()`));
    await click('[data-kb-open-glossary]');
    await waitFor('glossary manager reads real entries', () => run(`document.querySelectorAll('[data-kb-glossary-row]').length >= 2`));
    pass('glossary rows expose kind risk and status', await run(
      `[...document.querySelectorAll('[data-kb-glossary-row]')].some(r=>r.textContent.includes('产品/项目 · 低')) && [...document.querySelectorAll('[data-kb-glossary-row]')].some(r=>r.textContent.includes('术语 · 高'))`));
    await click('[data-dialog-close]');
    await waitFor('glossary dialog closed while source remains', () => run(
      `!document.querySelector('[data-kb-glossary-row]') && Boolean(document.querySelector('[data-kb-viewer]'))`
    ));
    await click('[data-kb-correction-generate]');
    await waitFor('clean copy generated from accepted scan', () => run(`${query('[data-kb-correction-save]')}?.disabled === false`));
    await click('[data-kb-correction-save]');
    await waitFor('clean copy saved through library.writeText', () => run(`document.querySelector('[data-kb-transcript-correction] [role=status]')?.textContent.includes('另存')`));
    pass('clean copy write used the legacy dedup channel', calls.writes.length > 0 && calls.transcript['transcript.correct.apply'] > 0);

    // Task 8: legacy source reader, rich floating controls, focus and narrow-window clamp.
    const sourceRoot = `(${query('[data-kb-viewer-path="' + meetingPath + '"]')})`;
    pass('legacy source modal shows title, description, path, count and three font sizes', await run(`(() => {
      const viewer = ${sourceRoot};
      return viewer?.getAttribute('data-kb-viewer-scale') === 'm'
        && viewer.textContent.includes('原文查看器')
        && viewer.textContent.includes('查看知识库原文')
        && viewer.querySelector('[data-kb-viewer-file-path]')?.textContent === '${meetingPath}'
        && viewer.querySelectorAll('[data-kb-viewer-scale-option]').length === 3
        && Number(viewer.querySelector('[data-kb-viewer-word-count]')?.dataset.kbViewerWordCount || 0) > 50;
    })()`));
    await click('[data-kb-viewer-toggle]');
    pass('markdown source and rendered modes both show the document', await run(
      `Boolean(${query('[data-kb-viewer-path="' + meetingPath + '"] [data-kb-viewer-content]')})`
    ));
    await click('[data-kb-viewer-close]');
    await waitFor('legacy viewer closes and returns focus', () => run(
      `!${query('[data-kb-viewer]')} && document.activeElement?.dataset.kbFilePath === '${meetingPath}'`
    ));

    const pdfPath = '产品调研/体验报告 #1.pdf';
    const pdfRow = '[data-kb-file-path="产品调研/体验报告 #1.pdf"]';
    await click('[data-kb-dir-path="产品调研"]');
    await waitFor('research files listed again', () => run(`Boolean(${query(pdfRow)})`));
    await click(pdfRow);
    await waitFor('rich viewer returns for PDF', () => run(`Boolean(${query('[data-kb-viewer] iframe')})`));
    window.setContentSize(420, 640);
    await run(`new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))`);
    pass('narrow overlay stays inside the viewport', await run(`(() => {
      const viewer = ${query('[data-kb-viewer]')};
      const rect = viewer?.getBoundingClientRect();
      return rect && rect.left >= 0 && rect.top >= 0 && rect.right <= window.innerWidth + 1 && rect.bottom <= window.innerHeight + 1;
    })()`));
    await click('[data-kb-viewer-zoom-in]');
    await click('[data-kb-viewer-zoom-in]');
    pass('viewer zoom persists and clamps', await run(`${query('[data-kb-viewer]')}?.dataset.kbViewerZoom === '1.2'`));
    await click('[data-kb-viewer-layout-toggle="reader"]');
    pass('reader mode is selected', await run(`${query('[data-kb-viewer]')}?.dataset.kbViewerLayout === 'reader'`));
    await run(`(() => {
      const viewer = document.querySelector('[data-kb-viewer]');
      viewer.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    })()`);
    await waitFor('rich viewer closes and returns focus', () => run(
      `!${query('[data-kb-viewer]')} && document.activeElement?.dataset.kbFilePath === '${pdfPath}'`
    ));
    window.setContentSize(1280,800);
    await waitFor('tree available',()=>run(`Boolean(${query(research)})`));
    await run(`${query(research)}.focus()`);
    await treeKey('ArrowRight');
    await waitFor('nested folder available',()=>run(`Boolean(${query(interviews)})`));
    await click(interviews);
    await waitFor('citation scope restored', () => run(
      `Boolean(${query('[data-kb-file-path="' + meetingPath + '"]')})`
    ));
    await click('[data-kb-glossary-entry]');
    await waitFor('toolbar opens glossary directly', () => run(`Boolean(document.querySelector('[data-kb-glossary-row]'))`));
    await click('[data-dialog-close]');
    await waitFor('glossary close returns to toolbar trigger', () => run(`document.activeElement?.dataset?.kbGlossaryEntry === ''`));
    fs.writeFileSync(meetingFile(), 'A\n\n\nB\n\n' + '中间段落'.repeat(120) + '\n\nA\n\nB');
    window.setContentSize(1280, 800);
    await waitFor('sidebar available for same-scope restore', () => run(
      `Boolean(${query(research)})`));
    await run(`${query(research)}.focus()`);
    await treeKey('ArrowRight');
    await waitFor('research tree expanded', () => run(`${query(research)}.getAttribute('aria-expanded') === 'true'`));
    await treeKey('ArrowRight');
    await waitFor('interview tree focused', () => run(`document.activeElement === ${query(interviews)}`));
    await treeKey('Enter');
    await waitFor('same-scope interview directory restored', () => run(
      `Boolean(${query('[data-kb-file-path="产品调研/访谈记录/会议纪要.md"]')})`));
    await click('[data-kb-tree] [data-kb-dir-path="notes"]');
    await waitFor('notes opened for narrow evidence', () => run(`Boolean(${query('[data-kb-file-path="notes/alpha.md"]')})`));
    window.setContentSize(420, 640);
    await click('[data-kb-dir-path="notes"]');
    await waitFor('kb file rows', () => run(`Boolean(${query('[data-kb-file-path="notes/alpha.md"]')})`));
    pass('rail opens the real personal KB tree', true);
    pass('breadcrumb and current directory are visible', await run(`Boolean(${query('[data-kb-breadcrumb]')}) && document.querySelector('.kb-current-head h3')?.textContent === 'notes'`));
    pass('ready and processing statuses are real', await run(`${query('[data-kb-file-status="notes/alpha.md"]')}?.textContent.includes('已索引') && ${query('[data-kb-file-status="notes/same.md"]')}?.textContent.includes('索引中')`));
    await waitFor('narrow library collapsed',()=>run(`Boolean(${query('[data-kb-library-expand]')})`));
    await click('[data-kb-library-expand]');
    await waitFor('sidebar restored for profile evidence', () => run(`Boolean(${query('[data-kb-personal]')})`));
    await click('[data-kb-details]');
    await click('[data-kb-tree] [data-kb-dir-path="notes"]');
    await waitFor('narrow tree closes after choosing a folder', () => run(`!!document.querySelector('[data-kb-library-expand]')`));
    window.setContentSize(1280, 800);
    await waitFor('wide directory available again', () => run(`Boolean(${query('[data-kb-personal]')})`));
    await waitFor('library profile available', () => run(`${query('[data-kb-profile-edit]')}?.disabled === false`));
    await click('[data-kb-profile-edit]');
    await waitFor('library profile edit dialog', () => run(`Boolean(${query('[data-kb-library-description]')})`));
    await setInput('[data-kb-library-description]', 'Library details written through the real owner');
    await click('[data-kb-library-save]');
    await waitFor('library description saved', () => run(
      `${query('[data-kb-profile-card]')}?.textContent.includes('Library details written')`));
    await click('[data-kb-personal]');
    await click('[data-kb-dir-path="notes"]');
    await waitFor('library profile reloaded', () => run(
      `${query('[data-kb-profile-card]')}?.textContent.includes('Library details written')`));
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
      const profile = ${query('[data-kb-profile-card="学习资料"]')};
      return profile?.textContent.includes('Legacy map library profile') &&
        profile.querySelector('img')?.getAttribute('src') === ${JSON.stringify(legacyCover)} &&
        document.querySelectorAll('[data-kb-profile-card]').length === 1;
    })()`));
    await click('[data-kb-dir-path="notes"]');
    await waitFor('switching back restores the first description', () => run(
      `${query('[data-kb-profile-card="notes"]')}?.textContent.includes('Library details written')`));
    await click('[data-kb-dir-path="学习资料"]');
    await waitFor('map library restored', () => run(`Boolean(${query('[data-kb-file-status="学习资料/Excluded.md"]')})`));
    for (const file of ['First', 'Second']) {
      await click(`[data-kb-choice="学习资料/${file}.md"] input`);
    }
    await click('[data-library-action="map"]');
    await waitFor('Bot picker opens',()=>run(`Boolean(${query('#kb-bot-search')})`));
    pass('only selected files offered to Bot', await run(`(() => {
      const text=document.querySelector('dialog[open]').textContent;
      return text.includes('First.md') && text.includes('Second.md') && !text.includes('Excluded.md');
    })()`));
    await run("document.querySelector('dialog[open]').dispatchEvent(new Event('cancel',{cancelable:true}))");
    await click('[data-kb-batch-cancel]');
    const pickStudy = path => click('[data-kb-batch-choice="学习资料/' + path + '"] input');
    await pickStudy('empty');
    pass('empty folder explains why all actions are disabled', await run(`
      document.querySelector('[data-library-count="0"]')?.innerText.includes('没有文件') &&
      document.querySelectorAll('[data-kb] [data-library-action]:disabled').length === 3`));
    await pickStudy('empty');
    await pickStudy('group');
    pass('a collapsed folder alone enables all three actions', await run(`
      !!document.querySelector('[data-library-count="1"]') &&
      document.querySelectorAll('[data-kb] [data-library-action]:enabled').length === 3`));
    await capture(1280, 790);
    await click('[data-kb-dir-toggle="学习资料/group"]');
    await pickStudy('group/nested');
    await pickStudy('group/First.md');
    await pickStudy('First.md');
    const expectedPaths = ['学习资料/First.md', '学习资料/group/'];
    for (const action of ['attach','map','quiz']) {
      await click('[data-library-action="' + action + '"]');
      await waitFor('folder confirmation for ' + action, () => run("!!document.querySelector('dialog [data-library-files]')"));
      const paths = await run("Array.from(document.querySelectorAll('dialog [data-library-files] li'), el => el.textContent)");
      pass(action + ' previews one folder instead of its children and keeps original batch selection',
        JSON.stringify(paths.sort()) === JSON.stringify(expectedPaths)
          && await run(`document.querySelector('dialog [data-library-kind="dir"]')?.textContent.trim() === '学习资料/group/'`)
          && await run(`
          document.querySelector('dialog').innerText.includes('共 2 项资料') &&
          !!document.querySelector('[data-kb-batch-count="4"]')`));
      await run("document.querySelector('dialog[open]').dispatchEvent(new Event('cancel',{cancelable:true}))");
    }
    await pickStudy('more');
    pass('folders containing many files stay one item and keep the map available', await run(`
      !!document.querySelector('[data-library-count="3"]') &&
      !document.querySelector('[data-library-action="map"]').disabled &&
      document.querySelectorAll('[data-kb] [data-library-action]:enabled').length === 3`));
    await pickStudy('First.md');
    pass('overlapping folder and child selections collapse to the folder entries', await run(`
      !!document.querySelector('[data-library-count="2"]') && !document.querySelector('[data-library-action="map"]').disabled`));
    await click('[data-kb-batch-cancel]');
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

    await click('[data-kb-personal]');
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
      await waitFor(`KB toolbar controls fit and can receive focus at ${width}px`, async () => await run(`(() => {
        const main = document.querySelector('main.workspace');
        const heading = document.querySelector('.kb-title-line');
        const controls = Array.from(document.querySelectorAll(
          '[data-kb-scope], [data-kb-sort], [data-kb-glossary-entry], [data-kb-content-import], [data-kb-refresh]'));
        if (controls.length !== 5) return false;
        const bounds = main.getBoundingClientRect();
        const focused = controls.every(control => {
          const rect = control.getBoundingClientRect();
          control.focus();
          return rect.width > 0 && rect.left >= bounds.left && rect.right <= bounds.right
            && document.activeElement === control;
        });
        return heading.scrollWidth <= heading.clientWidth + 1
          && main.scrollWidth <= main.clientWidth + 1 && focused;
      })()`), 2000);
      pass(`KB toolbar controls fit and can receive focus at ${width}px`, true);
    }
    window.setContentSize(760, 720);
    await waitFor('narrow KB back', () => run(`${query('[data-kb-back]')}?.getClientRects().length > 0`));
    pass('narrow KB layout exposes the directory back path', true);
    await click('[data-kb-back]');
    await waitFor('narrow KB root', () => run(`!document.querySelector('[data-kb-crumb]') &&
      document.activeElement === document.querySelector('.kb-file-list [data-kb-dir-path="notes"]')`));
    window.setContentSize(1280, 800);
    await click('.kb-file-list [data-kb-dir-path="notes"]');
    await waitFor('wide KB expanded to notes', () => run(`Boolean(${query('[data-kb-file-path="notes/alpha.md"]')})`));
    await waitFor('wide KB tree restored', () => run(`Boolean(${query('[data-kb-tree] [data-kb-dir-path="notes"]')})`));
    await click('[data-kb-tree] [data-kb-dir-path="notes"]');
    await waitFor('wide KB restored to notes', () => run(`Boolean(${query('[data-kb-crumb="notes"]')}) &&
      Boolean(${query('[data-kb-file-path="notes/alpha.md"]')})`));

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
    await waitFor('notes before D2', () => run(`Boolean(${query('[data-kb-crumb="notes"]')}) &&
      Boolean(${query('[data-kb-file-path="notes/alpha.md"]')})`));
    await click('[data-kb-content-import]');
    await waitFor('import menu for folder', () => run(`Boolean(${query('[data-kb-import-menu]:not([hidden])')})`));
    pass('import menu hides notes and keeps five available entries', await run(`(() => {
      const top = Array.from(document.querySelectorAll('[data-kb-import-menu-top]'), el => el.dataset.kbImportMenuTop);
      return JSON.stringify(top) === JSON.stringify(['files', 'folder', 'transfer', 'web', 'folder-new'])
        && !document.querySelector('[data-kb-import-menu-note]')
        && !document.querySelector('[data-kb-import-menu-item="note-new"]')
        && !document.querySelector('[data-kb-import-menu-item="note-import"]');
    })()`));
    await run(`document.querySelector('[data-kb-content-import]').focus();
      document.querySelector('[data-kb-content-import]').dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));`);
    await waitFor('import menu escape closes', () => run(`${query('[data-kb-import-menu]')}?.hidden === true`));
    await waitFor('escape returns focus to import trigger', () => run(`document.activeElement === ${query('[data-kb-content-import]')}`));
    await click('[data-kb-content-import]');
    await waitFor('import menu reopened', () => run(`Boolean(${query('[data-kb-import-menu]:not([hidden])')})`));
    await click('[data-kb-content-import]');
    await click('[data-kb-new-folder]');
    await waitFor('new folder dialog', () => run(`Boolean(${query('[data-kb-action-input]')})`));
    const actionInput = '[data-kb-action-input]';
    await setInput(actionInput, 'newdir');
    await run(`(() => { const button = ${query('[data-kb-action-confirm]')}; button.click(); button.click(); })()`);
    await waitFor('new folder read back', () => run(`Boolean(${query('[data-kb-dir-path="notes/newdir"]')})`));
    pass('new folder is written once and read back', d2Calls.mkdir.length === 1 && fs.existsSync(path.join(load('paths.ts').userContextsDir(uid), 'notes', 'newdir')));
    await click('[data-kb-crumb="notes"]');
    await waitFor('notes after mkdir', () => run(`Boolean(${query('[data-kb-more="notes/newdir"]')})`));
    await click('[data-kb-more="notes/newdir"]');
    await click('[data-kb-file-context-action="rename"]');
    await waitFor('rename dialog', () => run(`Boolean(${query('[data-kb-action-input]')})`));
    await setInput(actionInput, 'renamed');
    await click('[data-kb-action-confirm]');
    await waitFor('renamed folder read back', () => run(`Boolean(${query('[data-kb-dir-path="notes/renamed"]')})`));
    pass('rename is read back from the directory tree', d2Calls.rename.length === 1);
    await waitFor('notes parent after rename', () => run(`Boolean(${query('[data-kb-more="notes/renamed"]')})`));
    const deletesBeforeCancel = d2Calls.delete.length;
    await run(`${query('[data-kb-more="notes/renamed"]')}.focus()`);
    await click('[data-kb-more="notes/renamed"]');
    await click('[data-kb-file-context-action="delete"]');
    await waitFor('delete confirmation', () => run(`Boolean(${query('[data-kb-action-dialog="delete"]')})`));
    pass('delete confirmation focuses cancel', await run(`document.activeElement === ${query('[data-kb-action-cancel]')}`));
    await click('[data-kb-action-cancel]');
    await waitFor('delete canceled', () => run(`!${query('[data-kb-action-dialog="delete"]')}`));
    pass('delete cancel performs zero write', d2Calls.delete.length === deletesBeforeCancel);
    await waitFor('delete cancel restores focus', () => run(`document.activeElement?.dataset?.kbMore === 'notes/renamed'`));
    await click('[data-kb-more="notes/renamed"]');
    await click('[data-kb-file-context-action="delete"]');
    await waitFor('delete confirmation again', () => run(`Boolean(${query('[data-kb-action-confirm]')})`));
    await click('[data-kb-action-confirm]');
    await waitFor('deleted folder leaves tree', () => run(`!${query('[data-kb-dir-path="notes/renamed"]')}`));
    pass('confirmed delete is read back from the tree', d2Calls.delete.length === deletesBeforeCancel + 1);

    importCancel = true;
    await importViaMenu('[data-kb-import-menu-file]', 'canceled import settles', () => run(`${query('[data-kb-content-import]')}?.disabled === false`));
    pass('picker cancellation performs no upload and leaves no error', d2Calls.imports === 1
      && await run(`!${query('[data-kb-action-status="error"]')}`));
    importQueue.push({ name: 'imported.md', content: '# Imported\n\nSynthetic imported file.\n' });
    await importViaMenu('[data-kb-import-menu-file]', 'imported file read back', () => run(`Boolean(${query('[data-kb-file-path="notes/imported.md"]')})`));
    pass('file import uses the original context writer and reads back', d2Calls.imports === 2);
    importFailure = true;
    await importViaMenu('[data-kb-import-menu-file]', 'import failure is visible', () => run(`Boolean(${query('[data-kb-action-status="error"]')})`));
    importFailure = false;
    pass('import failure keeps the current directory', await run(`Boolean(${query('[data-kb-breadcrumb]')})`));
    folderQueue.push({ name: 'folder-a.md', content: '# Folder A\n' }, { name: 'folder-b.md', content: '# Folder B\n' });
    await importViaMenu('[data-kb-import-menu-folder]', 'folder import started', async () => {
      await new Promise(resolve => setTimeout(resolve, 50));
      return true;
    });
    await waitFor('folder import read back', () => run(`Boolean(${query('[data-kb-dir-path="notes/selected-library"]')})`));
    await click('[data-kb-dir-path="notes/selected-library"]');
    await waitFor('both imported files keep their containing directory', () => run(`Boolean(${query('[data-kb-file-path="notes/selected-library/folder-a.md"]')}) && Boolean(${query('[data-kb-file-path="notes/selected-library/folder-b.md"]')})`));
    pass('folder import writes and reads back both files', d2Calls.folders === 1);
    await click('[data-kb-crumb="notes"]');
    await click('[data-kb-more="notes/imported.md"]');
    await click('[data-kb-file-context-action="rename"]');
    await waitFor('duplicate rename dialog', () => run(`Boolean(${query('[data-kb-action-input]')})`));
    await setInput(actionInput, 'same.md');
    await click('[data-kb-action-confirm]');
    await waitFor('duplicate rename error', () => run(`Boolean(${query('[data-kb-action-error]')})`));
    pass('duplicate name keeps the original entry and reports the error', await run(`Boolean(${query('[data-kb-file-path="notes/imported.md"]')})`));
    await click('[data-kb-action-cancel]');
    await waitFor('duplicate dialog closed', () => run(`!${query('[data-kb-action-dialog]')}`));

    const duplicate = { name: 'imported.md', content: '# Imported\n\nSynthetic imported file.\n' };
    importQueue.push(duplicate);
    await importViaMenu('[data-kb-import-menu-file]', 'duplicates listed with the original path', () => run(`${query('[data-kb-duplicate-list]')}?.textContent.includes('notes/imported.md')`));
    await click('[data-kb-duplicate-cancel]');
    pass('canceling duplicate import issues no override', d2Calls.overrides === 0);
    importQueue.push(duplicate);
    await importViaMenu('[data-kb-import-menu-file]', 'duplicate confirmation', () => run(`Boolean(${query('[data-kb-duplicate-confirm]')})`));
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
      await selectLibrary(id);
      await waitFor('workspace selected', () => run(`${query('[data-kb-space]')}?.dataset.kbSpace === ${JSON.stringify(id)}`));
      await waitFor('space file tree', () => run(`document.querySelectorAll('[data-kb-tree] [data-kb-dir-path="notes"]').length > 1`));
      await run(`document.querySelectorAll('[data-kb-tree] [data-kb-dir-path="notes"]')[1].click()`);
      await waitFor('space source directory', () => run(`${query('[data-kb-space]')}?.dataset.kbSpace === ${JSON.stringify(id)} &&
        Boolean(${query('[data-kb-crumb="notes"]')}) &&
        Boolean(${query('[data-kb-file-path="notes/alpha.md"]')})`));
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
    await click('[data-kb-viewer-close]');
    await importViaMenu('[data-kb-import-menu-file]', 'space import claimed the actual unique name', () => importedSpacePath && run(`Boolean(${query(`[data-kb-file-path="${importedSpacePath}"]`)}) && Boolean(${query('[data-kb-action-status="success"]')})`));
    await waitFor('space import claimed the actual unique name', () => importedSpacePath && run(`Boolean(${query(`[data-kb-file-path="${importedSpacePath}"]`)}) && Boolean(${query('[data-kb-action-status="success"]')})`));
    const spaceFiles = load('features/project_files.ts');
    const copied = await spaceFiles.readSpaceTextFile(uid, sharedScopes[1], importedSpacePath);
    const elsewhere = await spaceFiles.readSpaceTextFile(uid, sharedScopes[0], importedSpacePath);
    const original = await spaceFiles.readSpaceTextFile(uid, sharedScopes[1], 'notes/alpha.md');
    pass('space import preserves existing bytes and writes only in the selected space',
      copied.ok && copied.content === '# Imported into space' && !elsewhere.ok && original.content.includes(sharedScopes[1]));
    await click(`[data-kb-more="${importedSpacePath}"]`);
    await click('[data-kb-file-context-action="rename"]');
    await setInput(actionInput, 'renamed.md');
    await click('[data-kb-action-confirm]');
    await waitFor('nested space rename', () => run(`Boolean(${query('[data-kb-file-path="notes/renamed.md"]')})`));
    await click('[data-kb-more="notes/renamed.md"]');
    await click('[data-kb-file-context-action="delete"]');
    await click('[data-kb-action-confirm]');
    await waitFor('space delete readback', () => run(`!${query('[data-kb-file-path="notes/renamed.md"]')} && Boolean(${query('[data-kb-action-status="success"]')})`));
    await click('[data-kb-content-import]');
    await waitFor('import menu for folder', () => run(`Boolean(${query('[data-kb-import-menu]:not([hidden])')})`));
    pass('import menu hides notes and keeps five available entries', await run(`(() => {
      const top = Array.from(document.querySelectorAll('[data-kb-import-menu-top]'), el => el.dataset.kbImportMenuTop);
      return JSON.stringify(top) === JSON.stringify(['files', 'folder', 'transfer', 'web', 'folder-new'])
        && !document.querySelector('[data-kb-import-menu-note]')
        && !document.querySelector('[data-kb-import-menu-item="note-new"]')
        && !document.querySelector('[data-kb-import-menu-item="note-import"]');
    })()`));
    await run(`document.querySelector('[data-kb-content-import]').focus();
      document.querySelector('[data-kb-content-import]').dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));`);
    await waitFor('import menu escape closes', () => run(`${query('[data-kb-import-menu]')}?.hidden === true`));
    await waitFor('escape returns focus to import trigger', () => run(`document.activeElement === ${query('[data-kb-content-import]')}`));
    await click('[data-kb-content-import]');
    await waitFor('import menu reopened', () => run(`Boolean(${query('[data-kb-import-menu]:not([hidden])')})`));
    await click('[data-kb-import-menu-folder-new]');
    await setInput(actionInput, 'space-new');
    await click('[data-kb-action-confirm]');
    await waitFor('space mkdir readback', () => run(`Boolean(${query('[data-kb-dir-path="notes/space-new"]')})`));
    pass('space create, rename and delete use native filesystem writers', true);

    await click('[data-kb-personal]');
    await waitFor('personal library scope selected', () => run(`${query('[data-kb-personal]')}?.getAttribute('aria-current') === 'page'`));
    pass('notes UI is hidden while stored note files remain intact', await run(`(() => {
      return !document.querySelector('[data-kb-tab="notes"]')
        && !document.querySelector('#kb-panel-notes')
        && Boolean(document.querySelector('[data-kb-scope]'));
    })()`));

    window.setContentSize(1280, 800);
    await openBotModule(run, 'task', bot.agent_id);
    const [spaceA, spaceB] = sharedScopes;
    await chooseBotSpace(run, waitFor, spaceA);
    await openBotModule(run, 'kb');
    pass('knowledge library no longer exposes Q&A history', await run(`(() => {
      const labels = ['历史问答', 'Past Q&A', '過去の質問', 'Perguntas anteriores'];
      return !labels.some(label => [...document.querySelectorAll('button')]
        .some(button => button.getAttribute('aria-label') === label))
        && !document.querySelector('[data-kb-qa-history-toggle], [data-kb-qa-sessions]');
    })()`));
    const add = '[data-kb-viewer] [data-library-action="attach"]';
    const chooseDestination = async () => {
      await click(add);
      await click('[data-library-bot="' + bot.agent_id + '"]');
      await waitFor('workspace permission checked', () => run(`${query('[data-library-confirm]')}?.disabled === false`));
      await click('[data-library-confirm]');
    };
    await openSharedSource(spaceA);
    await waitFor('choose Bot for selected workspace', () => run(`${query(add)}?.disabled === false`));
    window.setContentSize(520, 720);
    await run('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
    pass('long assistant and workspace names leave all preview actions accessible in a narrow window',
      await run(`(() => {
        const header = document.querySelector('.kb-source-modal');
        const bounds = header.getBoundingClientRect();
        return Boolean(header) &&
          ['viewer-toggle', 'download', 'open-external', 'viewer-close'].every(key => {
            const button = header.querySelector('[data-kb-' + key + ']');
            if (!button) return false;
            const rect = button.getBoundingClientRect();
            return rect.width > 0 && rect.left >= bounds.left - 1 && rect.right <= bounds.right + 1;
          });
      })()`));
    await capture(520, 760);
    window.setContentSize(1280, 800);
    await chooseDestination();
    const attached = '[data-composer-attachment-id]';
    await waitFor('library file reaches composer', () => run(`Boolean(${query('main[data-bot-module="task"]')} && ${query(attached)})`));
    const copy = attachments[0];
    pass('the assistant and workspace are bound to the selected revision',
      attachments.length === 1 && copy.payload.personalDraft.assistantId === bot.agent_id
      && copy.payload.personalDraft.spaceId === spaceA && copy.payload.spaceId === spaceA
      && copy.info.revision === require('node:crypto').createHash('sha256').update('# Shared source ' + spaceA + '\n').digest('hex')
      && await run(`${query(attached)}.dataset.composerAttachmentId === ${JSON.stringify(copy.info.attachmentId)}`));
    await chooseBotSpace(run, waitFor, spaceB);
    await waitFor('other draft stays empty', () => run(`${query('[data-composer-target-space]')}?.value === '${spaceB}' && !${query(attached)}`));
    await chooseBotSpace(run, waitFor, spaceA);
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
    await chooseDestination();
    await waitFor('same name files remain distinct', () => run(`document.querySelectorAll('${attached}').length === 2`));
    pass('personal source retains the workspace and never overwrites the other file', attachments.length === 2
      && attachments[1].channel === 'contexts.attachToDraft' && attachments[1].payload.personalDraft.spaceId === spaceA
      && attachments[1].info.attachmentId !== copy.info.attachmentId && attachments[1].info.revision !== copy.info.revision);
    await click('.composer-file-menu summary');
    await click('[data-composer-library]');
    const personalFile = 'dialog input[aria-label="notes/alpha.md"]';
    await waitFor('personal sources in chooser', () => run(`Boolean(${query(personalFile)})`));
    await click(personalFile);
    await click('dialog [data-ui-tab="space"]');
    await waitFor('same path in active workspace', () => run(`${query(personalFile)}?.checked === false`));
    await click(personalFile);
    await click('dialog [data-ui-tab="personal"]');
    await waitFor('personal selection retained', () => run(`${query(personalFile)}?.checked === true`));
    await run("document.querySelector('dialog[open]').dispatchEvent(new Event('cancel',{cancelable:true}))");
    pass('cancel preserves draft and copies nothing', attachments.length === 2 && await run(`document.querySelectorAll('${attached}').length === 2`));
    await click('.composer-file-menu summary');
    await click('[data-composer-library]');
    const personalFolder = 'dialog input[aria-label="notes"]';
    await waitFor('folders are selectable in Bot library chooser', () => run(`Boolean(${query(personalFolder)})`));
    await click(personalFolder);
    await waitFor('folder selection covers its children', () => run(`
      ${query(personalFolder)}?.checked === true &&
      ${query(personalFile)}?.checked === true &&
      ${query(personalFile)}?.disabled === true &&
      ${query('[data-pick-confirm]')}?.textContent.includes('(1)')`));
    await click('[data-pick-confirm]');
    await waitFor('Bot receives one folder attachment', () => run(`
      document.querySelectorAll('${attached}').length === 3 &&
      document.querySelectorAll('[data-composer-attachment-kind="folder"]').length === 1`));
    pass('Bot chooser attaches an entire folder as one entry', await run(`(() => {
      const folder=document.querySelector('[data-composer-attachment-kind="folder"]');
      return folder?.querySelector('span')?.textContent === 'notes/' &&
        !folder?.textContent.includes('alpha.md') &&
        !folder?.textContent.includes('same.md');
    })()`));
    await run(`document.querySelector('[data-composer-attachment-kind="folder"] [data-composer-attachment-remove]')?.click()`);
    await waitFor('folder attachment removed before study flow', () => run(`document.querySelectorAll('${attached}').length === 2`));
    await setInput('[data-composer-input]', 'unsent personal draft');
    await click('.composer [data-library-action="quiz"]');
    await waitFor('study request rejected before streaming', () => run("document.body.textContent.includes('fixture-study-rejection')"));
    const study = calls.studyRequests[0];
    pass('generation uses a separate draft and exact Bot workspace without sending draft text',
      calls.studyRequests.length === 1 && study.target.assistantId === bot.agent_id && study.target.spaceId === spaceA
      && study.content.includes('study-quiz') && !study.content.includes('unsent personal draft')
      && study.draftAttachments.draftCid !== copy.payload.cid && study.draftAttachments.selected.length === 2
      && await run(`${query('[data-composer-input]')}.value === 'unsent personal draft' && document.querySelectorAll('${attached}').length === 2`));
    await click('.composer-file-menu summary');
    await click('[data-composer-library]');
    await click('dialog [data-ui-tab="space"]');
    await waitFor('source selector reflects active space', () => run(`document.querySelector('#library-workspace')?.value === '${spaceA}'`));
    await run(`(() => {
      const field = document.querySelector('#library-workspace');
      field.value = '${spaceB}';
      field.dispatchEvent(new Event('change', {bubbles:true}));
    })()`);
    await waitFor('different source workspace', () => run(`document.querySelector('#library-workspace')?.value === '${spaceB}' && Boolean(${query(personalFile)})`));
    await click(personalFile);
    await click('[data-pick-confirm]');
    await waitFor('cross-space copy', () => run(`document.querySelectorAll('${attached}').length === 3`));
    const extra = attachments.at(-1);
    pass('cross-space file goes to the original draft without rebinding it',
      extra.payload.spaceId === spaceB && extra.payload.personalDraft.spaceId === spaceA
      && extra.info.revision !== copy.info.revision && extra.payload.copyToBot === true);
    await openBotModule(run, 'kb');
    await waitFor('library restored after second handoff', () => run(`Boolean(${query('[data-kb-scope]')})`));

    await waitFor('personal create button ready', () => run(`${query('[data-kb-create-library]')}?.disabled === false`));
    await click('[data-kb-create-library]');
    await waitFor('personal library create dialog', () => run(`Boolean(${query('[data-kb-create-library-dialog]')})`));
    pass('personal library create dialog matches the create layout', await run(`(() => {
      const dialog = ${query('[data-kb-create-library-dialog]')}?.closest('dialog');
      const name = dialog?.querySelector('[data-kb-library-name]');
      const cover = dialog?.querySelector('[data-kb-library-cover-preview]');
      const description = dialog?.querySelector('[data-kb-library-description]');
      const confirm = dialog?.querySelector('[data-kb-create-confirm]');
      if (!dialog || !name || !cover || !description || !confirm) return false;
      return dialog.textContent.includes('新建个人知识库')
        && Boolean(dialog.querySelector('[data-dialog-close]'))
        && dialog.querySelector('.kb-library-required')?.textContent.trim() === '*'
        && name.required
        && document.activeElement?.id === 'kb-library-name'
        && Boolean(dialog.querySelector('[data-kb-library-cover]'))
        && name.getBoundingClientRect().top < cover.getBoundingClientRect().top
        && cover.getBoundingClientRect().top < description.getBoundingClientRect().top
        && confirm.disabled;
    })()`));
    await setInput('[data-kb-library-name]', 'created-personal-library');
    await setInput('[data-kb-library-description]', 'Created personal library description');
    pass('personal create enables confirm after a name', await run(`${query('[data-kb-create-confirm]')}?.disabled === false`));
    const personalMkdirBefore = d2Calls.mkdir.length;
    await click('[data-kb-create-confirm]');
    await waitFor('created personal library visible', () => run(`Boolean(${query('[data-kb-dir-path="created-personal-library"]')})`));
    pass('personal library creation writes and selects the library', d2Calls.mkdir.length === personalMkdirBefore + 1
      && await run(`${query('[data-kb-profile-card="created-personal-library"]')}?.textContent.includes('Created personal library description')`));

    await waitFor('personal create button ready after creation', () => run(`${query('[data-kb-create-library]')}?.disabled === false`));
    await click('[data-kb-create-library]');
    await waitFor('personal duplicate dialog', () => run(`Boolean(${query('[data-kb-create-library-dialog]')})`));
    await setInput('[data-kb-library-name]', 'created-personal-library');
    await setInput('[data-kb-library-description]', 'This must not overwrite the existing library');
    await click('[data-kb-create-confirm]');
    await waitFor('duplicate personal name rejected', () => run(`Boolean(${query('[data-kb-create-error]')})`));
    pass('duplicate personal library is rejected', await run(
      `Boolean(${query('[data-kb-create-error]')}?.textContent.includes('已存在') && ${query('[data-kb-create-library-dialog]')})`));
    await click('[data-kb-create-cancel]');
    await waitFor('duplicate dialog closed', () => run(`!${query('[data-kb-create-library-dialog]')}`));
    pass('duplicate personal library keeps existing metadata',
      await run(`${query('[data-kb-profile-card="created-personal-library"]')}?.textContent.includes('Created personal library description')`));

    await waitFor('workspace create button ready', () => run(`${query('[data-kb-create-shared-library]')}?.disabled === false`));
    await click('[data-kb-create-shared-library]');
    await waitFor('workspace library create dialog', () => run(`Boolean(${query('[data-kb-create-shared-library-dialog]')})`));
    pass('workspace library create dialog matches the create layout', await run(`(() => {
      const dialog = ${query('[data-kb-create-shared-library-dialog]')}?.closest('dialog');
      const name = dialog?.querySelector('[data-kb-library-name]');
      const cover = dialog?.querySelector('[data-kb-library-cover-preview]');
      const description = dialog?.querySelector('[data-kb-library-description]');
      const confirm = dialog?.querySelector('[data-kb-create-confirm]');
      if (!dialog || !name || !cover || !description || !confirm) return false;
      return dialog.textContent.includes('新建工作空间知识库')
        && Boolean(dialog.querySelector('[data-dialog-close]'))
        && dialog.querySelector('.kb-library-required')?.textContent.trim() === '*'
        && name.required
        && document.activeElement?.id === 'kb-library-name'
        && Boolean(dialog.querySelector('[data-kb-library-cover]'))
        && name.getBoundingClientRect().top < cover.getBoundingClientRect().top
        && cover.getBoundingClientRect().top < description.getBoundingClientRect().top
        && confirm.disabled;
    })()`));
    await setInput('[data-kb-library-name]', 'created-workspace-library');
    await setInput('[data-kb-library-description]', 'Created workspace library description');
    await run(`(() => {
      const input = document.querySelector('[data-kb-create-shared-library-dialog] input[type=file]');
      const bytes = Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLttAAAAABJRU5ErkJggg=='), c => c.charCodeAt(0));
      const transfer = new DataTransfer();
      transfer.items.add(new File([bytes], 'workspace-cover.png', { type: 'image/png' }));
      input.files = transfer.files;
      input.dispatchEvent(new Event('change', { bubbles: true }));
    })()`);
    await waitFor('workspace cover encoded', () => run(`Boolean(document.querySelector('[data-kb-create-shared-library-dialog] img'))`));
    pass('workspace create enables confirm after a name', await run(`${query('[data-kb-create-confirm]')}?.disabled === false`));
    await click('[data-kb-create-confirm]');
    await waitFor('created workspace library selected', () => run(`${query('[data-kb-workspace][aria-current="page"]')}?.textContent.includes('created-workspace-library')`));
    pass('workspace library creation writes and selects the library', spaceCreates.length === 1
      && spaceCreates[0].name === 'created-workspace-library'
      && spaceCreates[0].description === 'Created workspace library description'
      && await run(`${query('[data-kb-space]')}?.dataset.kbSpace === ${JSON.stringify(spaceCreates[0].space_id)}`));
    await waitFor('empty workspace has add materials action', () => run(`!!document.querySelector('[data-kb-empty-add-content]:not(:disabled)')`));
    await click('[data-kb-empty-add-content]');
    await waitFor('empty workspace presents all import sources', () => run(`!!document.querySelector('[data-kb-import-menu]:not([hidden]) [data-kb-import-menu-folder]')`));
    await click('[data-kb-content-import]');
    await click('[data-kb-details]');
    await waitFor('workspace profile has a localized category and cover', () => run(`(() => {
      const profile = ${query('[data-kb-profile-card]')};
      return profile?.querySelector('img')?.naturalWidth === 1 &&
        profile.querySelector('[data-kb-profile-category]')?.textContent === '工作空间知识库' &&
        Boolean(profile.querySelector('.kb-owner-avatar'));
    })()`));
    pass('workspace profile omits placeholders', await run(`(() => {
      const profile = ${query('[data-kb-profile-card]')};
      return !profile?.textContent.includes('1 加入') && !profile.textContent.includes('分享')
        && !profile.querySelector('[data-kb-workspace-members]');
    })()`));

    await click('[data-kb-manage-dir="created-personal-library"]');
    await waitFor('personal library context menu', () => run(`Boolean(${query('[data-kb-context-menu]')})`));
    pass('personal library context menu has rename and recycle delete', await run(`(() => {
      const menu = ${query('[data-kb-context-menu]')};
      return menu?.textContent.includes('重命名') && menu?.textContent.includes('删除到回收站')
        && document.activeElement?.dataset.kbContextAction === 'rename';
    })()`));
    await click('[data-kb-context-action="rename"]');
    await waitFor('cross-scope personal rename dialog', () => run(`Boolean(${query('[data-kb-action-input]')})`));
    pass('cross-scope personal rename dialog opens', await run(
      `document.querySelector('dialog[open]')?.textContent.includes('重命名')
        && document.activeElement === ${query('[data-kb-action-input]')}`));
    await setInput('[data-kb-action-input]', 'renamed-personal-library');
    await click('[data-kb-action-confirm]');
    await waitFor('renamed personal library read back', () => run(
      `Boolean(${query('[data-kb-dir-path="renamed-personal-library"]')})`));
    pass('personal library rename uses the recycle owner', d2Calls.rename.length === 3
      && await run(`(${query('[data-kb-space]')}?.dataset.kbSpace ?? '') === ''`));

    await contextClick('[data-kb-dir-path="renamed-personal-library"]');
    await waitFor('renamed personal delete menu', () => run(`Boolean(${query('[data-kb-context-menu]')})`));
    await click('[data-kb-context-action="delete"]');
    await waitFor('personal recycle confirmation', () => run(`Boolean(${query('[data-kb-action-dialog="delete"]')})`));
    pass('personal recycle confirmation names the library', await run(
      `document.querySelector('dialog[open]')?.textContent.includes('删除到回收站')
        && document.querySelector('dialog[open]')?.textContent.includes('renamed-personal-library')`));
    const personalDeletesBefore = d2Calls.delete.length;
    await click('[data-kb-action-confirm]');
    await waitFor('renamed personal library recycled', () => run(
      `!${query('[data-kb-dir-path="renamed-personal-library"]')}`));
    pass('personal library delete uses recycle owner', d2Calls.delete.length === personalDeletesBefore + 1);
    const contextRecycleBatches = await load('features/recycle_bin.ts').listRecycleBatches(uid);
    pass('deleted personal library is listed for restore', contextRecycleBatches.some(batch =>
      batch.kind === 'context' && batch.display_items?.some(item =>
        item.title === 'renamed-personal-library')));

    await click(`[data-kb-manage-space="${spaceCreates[0].space_id}"]`);
    await waitFor('workspace context menu', () => run(`Boolean(${query('[data-kb-context-menu]')})`));
    pass('workspace context menu has rename and owner delete', await run(`(() => {
      const menu = ${query('[data-kb-context-menu]')};
      return menu?.textContent.includes('重命名') && menu?.textContent.includes('删除到回收站')
        && document.activeElement?.dataset.kbContextAction === 'rename';
    })()`));
    await click('[data-kb-context-action="rename"]');
    await waitFor('cross-scope workspace rename dialog', () => run(`Boolean(${query('[data-kb-action-input]')})`));
    await setInput('[data-kb-action-input]', 'renamed-workspace-library');
    await click('[data-kb-action-confirm]');
    await waitFor('renamed workspace selected', () => run(
      `${query('[data-kb-workspace][aria-current="page"]')}?.textContent.includes('renamed-workspace-library')`));
    pass('workspace rename reads back through spaces.update', spaceUpdates.length === 1
      && spaceUpdates[0].name === 'renamed-workspace-library'
      && spaceUpdates[0].space_id === spaceCreates[0].space_id);

    await contextClick(`[data-kb-workspace="${spaceCreates[0].space_id}"]`);
    await waitFor('renamed workspace delete menu', () => run(`Boolean(${query('[data-kb-context-menu]')})`));
    await click('[data-kb-context-action="delete"]');
    await waitFor('workspace delete confirmation', () => run(`Boolean(${query('[data-kb-action-dialog="delete"]')})`));
    await click('[data-kb-action-confirm]');
    await waitFor('deleted workspace leaves sidebar', () => run(
      `!${query(`[data-kb-workspace="${spaceCreates[0].space_id}"]`)} && (${query('[data-kb-space]')}?.dataset.kbSpace ?? '') === ''`));
    pass('workspace delete reads back through spaces.delete', spaceDeletes.length === 1
      && spaceDeletes[0] === spaceCreates[0].space_id);
    const allRecycleBatches = await load('features/recycle_bin.ts').listRecycleBatches(uid);
    pass('deleted workspace library is listed for restore', allRecycleBatches.some(batch =>
      batch.kind === 'workspace' && batch.label === 'renamed-workspace-library'
      && batch.display_items?.some(item => item.title === 'renamed-workspace-library')));

    for (const [batch, selector] of [
      [allRecycleBatches.find(row => row.kind === 'workspace' && row.label === 'renamed-workspace-library'),
        `[data-kb-workspace="${spaceCreates[0].space_id}"]`],
      [contextRecycleBatches.find(row => row.display_items?.some(item => item.title === 'renamed-personal-library')),
        '[data-kb-tree] [data-kb-dir-path="renamed-personal-library"]'],
    ]) {
      await click('[data-kb-bin]');
      const restore = `[data-kb-restore="${batch.id}"]`;
      await waitFor('library in recycle bin', () => run(`Boolean(${query(restore)})`));
      await click(restore);
      await waitFor('restored library listed', () => run(`Boolean(${query(selector)}) && !${query('[data-kb-bin-close]')}.disabled`));
      await click('[data-kb-bin-close]');
      pass('restored ' + batch.kind + ' is visible again', true);
    }

    // Web import: renderer validates the URL; the isolated IPC owner writes and reports the file name.
    await click('[data-kb-content-import]');
    await waitFor('import menu before web', () => run(`Boolean(${query('[data-kb-import-menu]:not([hidden])')})`));
    await click('[data-kb-import-menu-web]');
    await waitFor('web import dialog', () => run(`Boolean(${query('[data-kb-web-dialog]')})`));
    await setInput('[data-kb-web-url]', 'ftp://example.invalid');
    await click('[data-kb-web-submit]');
    await waitFor('web URL rejected', () => run(`Boolean(${query('[data-kb-web-error]')})`));
    await setInput('[data-kb-web-url]', 'https://example.com/page');
    await click('[data-kb-web-submit]');
    await waitFor('web import success', () => run(`${query('[data-kb-action-status="success"]')}?.textContent.includes('web-page.md')`));
    pass('web import uses the current directory and reports the created file', calls.webImport?.url === 'https://example.com/page'
      && fs.existsSync(path.join(load('paths.ts').userContextsDir(uid), 'web-page.md')));

    // Personal → workspace copy: conflict defaults to explicit confirmation; a missing source remains a partial failure.
    const destinationRoot = load('paths.ts').spaceFilesDir(uid, sharedScopes[1]);
    fs.mkdirSync(destinationRoot, { recursive: true });
    fs.writeFileSync(path.join(destinationRoot, 'transfer-conflict.md'), 'Existing workspace destination.\n');
    await click(`[data-kb-workspace="${sharedScopes[1]}"]`);
    await waitFor('destination workspace selected', () => run(`${query('[data-kb-space]')}?.dataset.kbSpace === ${JSON.stringify(sharedScopes[1])} && Boolean(${query('[data-kb-dir-path="notes"]')})`));
    await waitFor('workspace import button enabled', () => run(`!${query('[data-kb-content-import]')}?.disabled`));
    await click('[data-kb-content-import]');
    await waitFor('import menu before transfer', () => run(`Boolean(${query('[data-kb-import-menu]:not([hidden])')})`));
    await click('[data-kb-import-menu-transfer]');
    await waitFor('transfer dialog', () => run(`Boolean(${query('[data-kb-transfer-dialog]')})`));
    await run(`(() => { const select = ${query('[data-kb-transfer-source]')}; select.value = 'personal:'; select.dispatchEvent(new Event('change', { bubbles: true })); })()`);
    await waitFor('personal source tree', () => run(`Boolean(${query('[data-kb-transfer-tree] [data-kb-dir-path="parity-transfer"]')})`));
    await run(`(() => { const select = ${query('[data-kb-transfer-dir]')}; select.value = 'parity-transfer'; select.dispatchEvent(new Event('change', { bubbles: true })); })()`);
    await waitFor('source transfer files', () => run(`Boolean(${query('[data-kb-transfer-file="parity-transfer/transfer-conflict.md"]')})`));
    await click('[data-kb-transfer-file="parity-transfer/transfer-conflict.md"] input');
    await click('[data-kb-transfer-file="parity-transfer/transfer-broken.md"] input');
    await click('[data-kb-transfer-submit]');
    await waitFor('transfer conflict confirmation', () => run(`Boolean(${query('[data-kb-transfer-conflict-list]')})`));
    pass('transfer conflict names both source and destination and defaults to skipping', await run(
      `${query('[data-kb-transfer-conflict-list]')}?.textContent.includes('transfer-conflict.md')
        && Boolean(${query('[data-kb-transfer-conflict-copy]')})`));
    await click('[data-kb-transfer-conflict-copy]');
    await waitFor('transfer partial failure', () => run(`${query('[data-kb-action-status="error"]')}?.textContent.includes('transfer-broken.md')`));
    const copiedWorkspace = fs.readdirSync(destinationRoot).find(name => name.startsWith('transfer-conflict') && name !== 'transfer-conflict.md');
    pass('explicit conflict creates a safe copy and keeps the failure receipt', Boolean(copiedWorkspace)
      && fs.readFileSync(path.join(destinationRoot, copiedWorkspace), 'utf8').includes('Personal transfer source')
);

    // Workspace → personal move: two-step move confirmation and source readback.
    const moveWorkspaceRoot = load('paths.ts').spaceFilesDir(uid, sharedScopes[1]);
    fs.writeFileSync(path.join(moveWorkspaceRoot, 'move-source.md'), '# Move source\n');
    await click('[data-kb-dir-path="notes"]');
    await waitFor('personal notes move destination', () => run(`Boolean(${query('[data-kb-file-path="notes/alpha.md"]')})`));
    await click('[data-kb-content-import]');
    await waitFor('import menu before move', () => run(`Boolean(${query('[data-kb-import-menu]:not([hidden])')})`));
    await click('[data-kb-import-menu-transfer]');
    await waitFor('move dialog', () => run(`Boolean(${query('[data-kb-transfer-dialog]')})`));
    await run(`(() => { const select = ${query('[data-kb-transfer-source]')}; select.value = 'space:${sharedScopes[1]}'; select.dispatchEvent(new Event('change', { bubbles: true })); })()`);
    await waitFor('workspace source file', () => run(`Boolean(${query('[data-kb-transfer-file="move-source.md"] input')})`));
    await click('[data-kb-transfer-file="move-source.md"] input');
    await click('[data-react-segment="move"]');
    await click('[data-kb-transfer-submit]');
    await waitFor('move warning requires confirmation', () => run(`Boolean(${query('[data-kb-transfer-move-warning]')})`));
    await click('[data-kb-transfer-submit]');
    await waitFor('cross-library move read back', () => run(`Array.from(document.querySelectorAll('[data-kb-file-path]')).some(row => row.dataset.kbFilePath.includes('notes/move-source.md'))`));
    const movedTarget = fs.existsSync(path.join(load('paths.ts').userContextsDir(uid), 'notes/move-source.md')) ? 'move-source.md' : '';
    pass('confirmed cross-library move copies then removes the source', Boolean(movedTarget)
      && !fs.existsSync(path.join(moveWorkspaceRoot, 'move-source.md')));

    // Whole personal-library migration is a separate explicit confirmation and preserves the source.
    await click('[data-kb-dir-path="notes"]');
    await click('[data-kb-content-import]');
    await waitFor('import menu before migration', () => run(`Boolean(${query('[data-kb-import-menu]:not([hidden])')})`));
    await click('[data-kb-import-menu-transfer]');
    await waitFor('migration dialog host', () => run(`Boolean(${query('[data-kb-transfer-dialog]')})`));
    await click('[data-react-segment="library"]');
    await waitFor('migration form', () => run(`Boolean(${query('[data-kb-migrate-dialog]')})`));
    await waitFor('migration source options', () => run(`Boolean(${query('[data-kb-migrate-from="migration-source"]')})`));
    await click('[data-kb-migrate-from="migration-source"]');
    await waitFor('migration destination options', () => run(`Boolean(${query('[data-kb-migrate-to="migration-target"]')})`));
    await click('[data-kb-migrate-to="migration-target"]');
    await waitFor('migration submit enabled', () => run(`!${query('[data-kb-migrate-submit]')}?.disabled`));
    await click('[data-kb-migrate-submit]');
    await waitFor('migration complete', () => run(`${query('[data-kb-action-status="success"]')}?.textContent.includes('已复制 1')`));
    pass('migration copies through the Library owner, reconciles, and preserves source', calls.migration?.from === 'migration-source'
      && calls.reconciled === true
      && fs.existsSync(path.join(load('paths.ts').userContextsDir(uid), 'migration-source/unique.md'))
      && fs.readFileSync(path.join(load('paths.ts').userContextsDir(uid), 'migration-target/unique.md'), 'utf8').includes('Migration unique'));

    // Batch selection includes files and a folder; archive/delete is per-item and failures remain visible.
    await click('[data-kb-dir-path="parity-transfer"]');
    await waitFor('batch parent', () => run(`Boolean(${query('[data-kb-file-path="parity-transfer/batch-alpha.md"]')})`));
    await click('[data-kb-batch-choice="parity-transfer/batch-alpha.md"] input');
    await click('[data-kb-batch-choice="parity-transfer/batch-fail.md"] input');
    await click('[data-kb-batch-choice="parity-transfer/batch-dir"] input');
    await waitFor('batch bar', () => run(`Boolean(${query('[data-kb-batch-bar]')})`));
    pass('batch confirmation reports selected count', await run(
      `${query('[data-kb-batch-count]')}?.textContent.includes('3')`));
    await click('[data-kb-batch-more]');
    await click('[data-kb-batch-delete]');
    await waitFor('batch delete confirmation', () => run(`Boolean(${query('[data-kb-batch-delete-confirm]')})`));
    pass('batch confirmation reports files, folders and nested semantics', await run(
      `${query('[data-kb-batch-nested-warning]')}?.textContent.includes('子项')`));
    await click('[data-kb-batch-delete-confirm]');
    await waitFor('batch tree read back', () => run(`!${query('[data-kb-file-path="parity-transfer/batch-alpha.md"]')} && !${query('[data-kb-dir-path="parity-transfer/batch-dir"]')}`));
    await waitFor('batch partial failure shown', () => run(`${query('[data-kb-action-status="error"]')}?.textContent.includes('batch-fail.md')`));
    const recycleAfterBatch = await load('features/recycle_bin.ts').listRecycleBatches(uid);
    pass('successful batch entries are recycled and tree is re-read', calls.batchDelete === 1
      && !fs.existsSync(path.join(load('paths.ts').userContextsDir(uid), 'parity-transfer/batch-alpha.md'))
      && !fs.existsSync(path.join(load('paths.ts').userContextsDir(uid), 'parity-transfer/batch-dir'))
      && recycleAfterBatch.some(batch => batch.display_items?.some(item => item.title.includes('batch-alpha.md')))
      && recycleAfterBatch.some(batch => batch.display_items?.some(item => item.title.includes('batch-dir'))));

    pass('knowledge base discover tab is hidden and requests no catalog data',
      calls.discover.length === 0 && await run(`(() => {
        return !document.querySelector('[data-kb-tab="discover"]')
          && !document.querySelector('#kb-panel-discover')
          && !document.querySelector('[data-kb-tab="library"]')
          && Boolean(document.querySelector('#kb-panel-library:not([hidden])'));
      })()`));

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
