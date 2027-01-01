const { app, BrowserWindow, clipboard, dialog, ipcMain, protocol, session, shell } = require('electron');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { openBotModule } = require('./bot-workbench-nav.cjs');

const root = path.resolve(__dirname, '../../..');
const rendererEntry = path.resolve(process.argv[2]);
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'cogseed-workspace-parity-'));
const projectDir = fs.realpathSync(fs.mkdtempSync(path.join(profile, 'project-')));
process.env.COGSEED_WORKSPACE_ROOT = path.join(profile, 'data');
process.env.COGSEED_VARIANT_BASE_DIR = path.join(profile, 'variants');
process.env.NODE_ENV = 'test';
app.setPath('userData', path.join(profile, 'electron'));
require('tsx/cjs');
require('tsx/esm/api').register();
const load = file => require(path.join(root, 'src/main', file));
const tables = {
  zh: require('../../../src/renderer/locales/zh.json'), en: require('../../../src/renderer/locales/en.json'),
};
const uid = 'react-workspace-parity-fixture';
const marker = name => `[data-workspace-action="${name}"]`;
const button = name => 'button' + marker(name);
const input = '[data-bot-workspace-name]';
const save = button('save-space');
const confirmation = 'dialog[open]:has([data-settings-confirm-cancel])';
const confirm = confirmation + ' [data-settings-confirm-submit]';
const cancel = confirmation + ' [data-settings-confirm-cancel]';
let window;

async function waitFor(label, check, limit = 5000) {
  const end = Date.now() + limit;
  while (Date.now() < end) {
    const result = await check();
    if (result) return result;
    await new Promise(resolve => setTimeout(resolve, 35));
  }
  throw new Error('Expected ' + label);
}

async function seedAsset(spaceId, name, statement, access = 'task') {
  const store = load('features/cognition/ontology-md/store.ts');
  const id = 'fixture-' + name;
  await store.createOntologyMd(uid, { id, title: name, scope: 'workspace', scopeId: spaceId, access });
  const doc = await store.mutateOntologyMd(uid, id, { kind: 'upsertRule', title: name, body: statement });
  const rule = doc.parsed.rules.find(row => row.title === name);
  return load('features/cognition/ontology-md/ref-id.ts').safeMdReadRefId('rule', id, name, rule.anchorId);
}

protocol.registerSchemesAsPrivileged([{ scheme: 'chat-media', privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true } }]);
app.whenReady().then(async () => {
  session.defaultSession.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*'] }, (_details, done) => done({ cancel: true }));
  const catalogRequests = [];
  const hubSnapshot = {
    content_id: 'fixture-hub-study', template_kind: 'workspace', name: '平台学习模板', summary: '用于隔离验收的模板',
    version: '1.2.3', status: 'published', fill_ins: [{ id: 'topic', label_zh: '学习主题' }],
    config: { prerequisites: [{ connector_type: 'github' }], suggested_name: '平台学习空间', goal_zh: '明确学习目标', instructions_zh: '本周复盘{{topic}}' },
    references: [{ kind: 'role_template', source: 'builtin', id: 'student', usage: 'primary_role', availability: 'available' }],
  };
  hubSnapshot.config_sha256 = load('features/marketplace/template-catalog.ts').computeTemplateContentSha256(hubSnapshot);
  globalThis.fetch = async (url, options) => {
    const pathname = new URL(String(url)).pathname;
    const route = '/marketplace/workspace-templates/';
    if (!pathname.startsWith(route)) throw new Error('Network disabled in the workspace fixture');
    const action = pathname.slice(route.length);
    const request = JSON.parse(options.body);
    catalogRequests.push({ action, request });
    if (action === 'list') return Response.json({ code: 0, list: [hubSnapshot], total: 1 });
    if (action === 'detail' && request.content_id === hubSnapshot.content_id) return Response.json({ code: 0, ...hubSnapshot });
    if (action === 'content' && request.content_id === hubSnapshot.content_id && request.version === hubSnapshot.version) {
      return Response.json({ code: 0, ...hubSnapshot });
    }
    throw new Error('Unexpected Hub fixture route: ' + pathname);
  };
  const opened = [];
  const revealed = [];
  const previews = [];
  const copied = [];
  clipboard.writeText = text => copied.push(text);
  shell.showItemInFolder = filename => { revealed.push(filename); };
  protocol.handle('chat-media', async request => {
    const target = await load('features/personal_bot_artifacts.ts').resolvePersonalBotPreviewMedia(uid, request.url);
    target.assertCurrent();
    previews.push(target.path);
    return new Response(fs.readFileSync(target.path), { headers: { 'Content-Type': target.mime } });
  });
  shell.openExternal = async () => {};
  shell.openPath = async filename => { opened.push(filename); return ''; };
  dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [projectDir] });

  load('features/users.ts').activateUser(uid);
  load('features/onboarding_state.ts').setOnboardingCompleted(true);
  const spaces = load('features/spaces.ts');
  const bots = load('features/personal_bot.ts');
  const agent = await load('features/agents.ts').createPersonalAssistantForUser(uid, {
    name: '隔离空间助手', instructions: '只用隔离夹具',
  });
  await bots.addPersonalBotToShelf(uid, agent.agent_id);
  const skill = await load('features/skills.ts').createCustomSkillForUser(uid, 'workspace-parity-skill', '仅空间编辑回归');
  assert.ok(skill);
  const peer = await load('features/agents.ts').createPersonalAssistantForUser(uid, { name: '另一位助手' });
  await bots.addPersonalBotToShelf(uid, peer.agent_id);
  const other = await spaces.createSpace(uid, { name: '对照空间', extra_agents: [agent.agent_id] });
  assert.ok(other.ok);
  window = new BrowserWindow({ show: false, width: 1200, height: 850, webPreferences: {
    sandbox: true, contextIsolation: true, backgroundThrottling: false, preload: path.join(root, 'src/main/preload.js'),
  } });
  load('ipc/security.ts').bindMainRendererIpc(window.webContents, rendererEntry);
  load('ipc/index.ts').register();
  ipcMain.on('cogseed:bootI18n', event => { event.returnValue = { ok: true, lang: 'zh', tables }; });
  await window.loadFile(rendererEntry);
  const run = code => window.webContents.executeJavaScript(code, true);
  const query = selector => `document.querySelector(${JSON.stringify(selector)})`;
  const click = async selector => {
    await waitFor('enabled ' + selector, () => run(`Boolean(${query(selector)}?.getClientRects().length && !${query(selector)}.disabled)`));
    await run(`${query(selector)}.focus(); ${query(selector)}.click()`);
  };
  const waitForText = (selector, text) => waitFor(text, () => run(`${query(selector)}?.textContent.includes(${JSON.stringify(text)})`));
  const fill = async (selector, value) => run(`(() => {
    const field = ${query(selector)};
    field.value = ${JSON.stringify(value)};
    field.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  const choose = async (selector, value) => run(`(() => {
    const select = ${query(selector)};
    select.value = ${JSON.stringify(value)};
    select.dispatchEvent(new Event('change', { bubbles: true }));
  })()`);
  await waitFor('workspace navigation', () => run(`Boolean(${query('#bot-account-menu-trigger')})`));
  await openBotModule(run, 'workspace');
  await click(button('from-template'));
  await click(button('scenario-education'));
  const advanced = '[data-workspace-advanced] > summary';
  assert.equal(await run(`${query('[data-workspace-advanced]')}.open`), false);
  assert.ok(await run(`${query(input)}.getClientRects().length && ${query('[data-workspace-outcome]')}.getClientRects().length`));
  assert.equal(await run(`${query('[data-workspace-type]')}.checkVisibility()`), false);
  await click('[data-dialog-close]');
  await waitFor('close without saving', () => run(`!${query(input)}`));
  assert.equal((await spaces.listSpaces(uid)).length, 1);
  await click(button('from-template'));
  await click(button('scenario-education'));
  await click(advanced);
  assert.equal(await run(`${query(input)}.value`), tables.zh['ws.scenario.education.name']);
  assert.equal(await run(`${query('[data-workspace-role]')}.value`), 'student');
  const supportingRole = '[data-workspace-secondary-role="1"]';
  assert.equal(await run(`${query(supportingRole)}.value`), 'scholar');
  const scholarLabel = tables.zh['ws.role_template.scholar.name'];
  await waitForText('[data-workspace-dependencies]', scholarLabel);
  await choose(supportingRole, '');
  await waitFor('removed supporting role to leave the capability preview', () => run(`!${query('[data-workspace-dependencies]')}?.textContent.includes(${JSON.stringify(scholarLabel)})`));
  await choose(supportingRole, 'scholar');
  await waitForText('[data-workspace-dependencies]', scholarLabel);
  await waitFor('visible local template dependencies', () => run(`Boolean(${query('[data-workspace-dependencies] [data-dependency-state=missing]')})`));
  await fill(input, '模板空间');
  await click(save);
  await click(cancel);
  assert.equal((await spaces.listSpaces(uid)).some(row => row.name === '模板空间'), false);
  assert.equal(await run(`${query(input)}.value`), '模板空间');
  await click(save);
  await click(confirm);
  const created = await waitFor('template dependencies installed and workspace saved', async () => {
    const rows = await spaces.listSpaces(uid);
    const found = rows.find(row => row.name === '模板空间');
    if (!found) {
      const activeError = await run(`${query('dialog[open] p.plugin-install-error')}?.textContent`);
      if (activeError) throw new Error(activeError);
    }
    return found;
  }, 12000);
  const spaceId = created.space_id;
  assert.equal(created.primary_template_id, 'student');
  assert.deepEqual(created.secondary_template_ids, ['scholar']);
  await waitForText('[data-space-detail]', '模板空间');

  const spaceRow = id => `button[data-space-id="${id}"]`;
  const captureSpace = async name => {
    const dir = process.env.COGSEED_WORKSPACE_EVIDENCE;
    if (!dir) return;
    fs.mkdirSync(dir, { recursive: true });
    await run('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
    fs.writeFileSync(path.join(dir, `${name}.png`), (await window.webContents.capturePage()).toPNG());
  };
  await click(spaceRow(other.space.space_id));
  await waitForText('[data-space-detail]', tables.zh['rendererNext.spaces.tasksEmpty']);
  assert.ok(await run(`(() => {
    const selected = ${query(spaceRow(other.space.space_id))};
    const previous = ${query(spaceRow(spaceId))};
    const style = getComputedStyle(selected);
    const detail = ${query('[data-space-detail]')};
    return selected.getAttribute('aria-current') === 'true' && !previous.hasAttribute('aria-current')
      && style.backgroundColor !== getComputedStyle(previous).backgroundColor && style.boxShadow === 'none'
      && (!selected.matches(':focus-visible') || style.outlineStyle !== 'none')
      && !detail.textContent.includes(${JSON.stringify(tables.zh['rendererNext.spaces.noDescription'])})
      && detail.querySelector('h2').textContent === selected.querySelector('strong').textContent;
  })()`), 'Selection and focus are distinct and empty summaries are omitted');
  await run(`${query(spaceRow(other.space.space_id))}.blur()`);
  await captureSpace('workspace-selected');
  await click(spaceRow(spaceId));
  await waitForText('[data-space-detail]', '模板空间');
  for (const width of [1200, 520]) {
    window.setContentSize(width, 850);
    await waitFor(`workspace layout at ${width}`, () => run(`innerWidth === ${width}`));
    assert.ok(await run(`(() => {
      const detail = ${query('[data-space-detail]')};
      const labels = detail.querySelectorAll('dt');
      const buttons = [...detail.querySelectorAll('.workspace-space-heading [data-workspace-action]')];
      return detail.scrollWidth <= detail.clientWidth + 1 && ${query('main')}.scrollWidth <= ${query('main')}.clientWidth + 1
        && (labels[0].getBoundingClientRect().top === labels[1].getBoundingClientRect().top) === ${width === 1200}
        && buttons.length === 3 && buttons.every(btn => btn.getBoundingClientRect().width > 0
          && (btn.getAttribute('aria-label') || btn.textContent.trim()))
        && !detail.textContent.includes(${JSON.stringify(projectDir)});
    })()`), `Workspace facts and named actions fit at ${width}`);
    await captureSpace(`workspace-${width}`);
  }
  await click('[data-space-back]');
  await waitFor('space list regains focus', () => run(`document.activeElement === ${query(spaceRow(spaceId))}`));
  window.setContentSize(1200, 850);
  await click(spaceRow(spaceId));
  await click(button('edit-space'));
  await click(advanced);
  await click(button('pick-directory'));
  await click(confirm);
  await click('[data-workspace-advanced] details > summary');
  await click(`input[name="extra_skills"][value="${skill.id}"]`);
  await click(`input[name="extra_agents"][value="${agent.agent_id}"]`);
  await fill('[data-workspace-instructions]', '空间设置已更新');
  await click(advanced);
  await click(save);
  await waitForText('[data-space-detail]', '空间设置已更新');
  const edited = await spaces.getSpace(uid, spaceId);
  assert.equal(edited.project_dir, projectDir);
  assert.ok(edited.extra_agents.includes(agent.agent_id));
  assert.ok(edited.extra_skills.includes(skill.id));

  const conversation = await load('features/chats.ts').createConversation(uid, {
    agentId: agent.agent_id, personalBotAgentId: agent.agent_id, spaceId, title: '模板空间中的任务',
  });
  const cid = conversation.conversation_id;
  const { task: workspaceTask } = await load('features/cogseed_backend/task-store.ts').createCogSeedTask(uid, {
    requestId: 'req-fixture-workspace-task', task: '模板空间中的任务',
    agentId: agent.agent_id, conversationId: cid, spaceId,
  });
  const taskId = workspaceTask.taskId;
  const taskRow = `[data-space-task-id="${taskId}"]`;
  const messagesFile = load('util/project-layout.ts').conversationMessageFile(uid, cid, conversation.project_id ?? null);
  fs.writeFileSync(messagesFile, JSON.stringify({
    id: 'workspace-task-message', ts: '2026-12-01T00:00:00Z', from: 'user', to: [agent.agent_id], text: '只属于此工作空间的历史内容',
  }) + '\n');
  const artifact = path.join(load('paths.ts').spaceContentDir(uid, spaceId), 'imports', 'seed-output.txt');
  fs.mkdirSync(path.dirname(artifact), { recursive: true });
  fs.writeFileSync(artifact, 'Synthetic space artifact');
  await seedAsset(spaceId, 'inside', 'Only this space asset belongs here');
  await seedAsset(other.space.space_id, 'outside', 'Other space asset must stay out');

  await click(`button[data-space-id="${spaceId}"]`);
  await waitFor('workspace task row', () => run(`Boolean(${query(taskRow)})`));
  await click(`${taskRow} ${marker('open-space-task')}`);
  await waitFor('workspace task detail', () => run(
    `Boolean(document.querySelector('[data-run-center-detail][data-detail-task-id="${taskId}"]'))`));
  await click(`[data-run-center-open-chat="${taskId}"]`);
  await waitFor('workspace task opens its exact conversation', () => run(
    `${query('#assistant-thread-title')}?.textContent === '隔离空间助手'
      && ${query('.thread-history')}?.textContent.includes('只属于此工作空间的历史内容')
      && ${query('[data-composer-target-space]')}?.value === ${JSON.stringify(spaceId)}
      && ${query('[data-composer-input]')}?.disabled === false`));
  await openBotModule(run, 'workspace');
  await click(`button[data-space-id="${spaceId}"]`);
  await click('[data-workspace-tab="artifacts"]');
  await click(button('open-space-artifact'));
  await waitFor('artifact opened through validated host path', () => opened.includes(artifact));
  await click('[data-workspace-tab="assets"]');
  await click(button('open-space-asset'));
  await waitForText('dialog[open]', 'Only this space asset belongs here');
  assert.doesNotMatch(await run(`${query('[data-space-detail]')}.textContent`), /outside/);
  await click(button('close-space-asset'));

  await seedAsset(spaceId, 'private', 'Only its owner may read this', 'owner_only');

  await click(button('start-space-task'));
  await waitFor('scoped assistant choice', () => run(`Boolean(${query('[data-workspace-task-assistant]')}?.querySelector(${JSON.stringify(`option[value="${agent.agent_id}"]`)}))`));
  await choose('[data-workspace-task-assistant]', agent.agent_id);
  await click(button('start-space-task-confirm'));
  await waitFor('exact selected assistant and workspace composer', () => run(`${query('[data-composer-target-space]')}?.value === ${JSON.stringify(spaceId)}
    && ${query('#assistant-thread-title')}?.textContent === '隔离空间助手'`));
  assert.ok((await load('features/personal_bot_workspace.ts').listPersonalBotWorkspaces(uid, agent.agent_id)).some(row => row.space_id === spaceId));
  const composerScope = '[data-composer-target-space]';
  const scopedSkill = `[data-composer-workspace-skill="${skill.id}"]`;
  const skillOption = `[data-picker-choice="${skill.id}"]`;
  const workspaceSkills = await run(`window.cogseed.invoke('personal_bot.workspace_skills', ${JSON.stringify({ assistantId: agent.agent_id, spaceId })})`);
  assert.equal(workspaceSkills.ok, true, workspaceSkills.error);
  assert.ok(workspaceSkills.skills.some(row => row.id === skill.id));
  await click('[data-composer-recipient]');
  await waitFor('open the resource picker', () => run(`Boolean(${query('[data-picker-tab="skills"]')})`));
  await click('[data-picker-tab="assets"]');
  const picker = '[data-composer-recipient-menu]';
  await waitForText(picker, 'inside');
  assert.doesNotMatch(await run(`${query(picker)}.textContent`), /outside/);
  assert.equal(await run(`Array.from(${query(picker)}.querySelectorAll('[data-picker-choice]'))
    .find(button => button.textContent.includes('private'))?.disabled`), true);
  await click('[data-picker-tab="skills"]');
  await waitFor('saved workspace Skill offered in the composer', () => run(`Boolean(${query(skillOption)})`));
  await click(skillOption);
  await waitFor('workspace Skill chosen', () => run(`Boolean(${query(scopedSkill)})`));
  await choose(composerScope, 'default');
  await waitFor('space-only explicit Skill choice absent in the default scope', () => run(
    `${query(composerScope)}?.value === 'default' && !${query(scopedSkill)}`));
  await choose(composerScope, spaceId);
  await waitFor('original workspace restores its chosen Skill to its draft', () => run(
    `${query(composerScope)}?.value === ${JSON.stringify(spaceId)} && Boolean(${query(scopedSkill)})`));

  const otherId = other.space.space_id;
  const draft = '[data-composer-input]';
  const attachmentId = '[data-composer-attachment-id]';
  const checkTarget = async name => {
    await waitFor('current destination on workspace selector', () => run(
      `${query(composerScope)}?.getAttribute('aria-description') === ${JSON.stringify('本次发送到「' + name + '」')}`));
    assert.doesNotMatch(await run(`${query('.composer-card')}.innerText`), /本次发送到/);
  };
  const selected = id => waitFor('validated space ' + id, () => run(`
    ${query(composerScope)}?.value === ${JSON.stringify(id)} && ${query(draft)}?.disabled === false`));
  const defaultOnly = () => waitFor('default-only assistant can compose directly', () => run(`
    ${query(composerScope)}?.value === 'all' && ${query(draft)}?.disabled === false && !${query('[data-thread-team-open]')}
    && ${query(composerScope)}.getAttribute('aria-description') === '本次发送到「默认空间」'
    && Array.from(${query(composerScope)}.options, item => item.value).join(',') === 'all,default,:add-space'`));
  const setDraft = value => run(`(() => {
    const field = ${query(draft)};
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(field, ${JSON.stringify(value)});
    field.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  const pickFile = async id => {
    const file = path.join(profile, id, 'report.txt');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, id === spaceId ? 'Amount 125.50' : 'Amount 970.00');
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [file] });
    await click('.composer-file-menu summary');
    await click('[data-composer-attach-file]');
    await waitForText(attachmentId, 'report.txt');
    const selectedId = await run(`${query(attachmentId)}.dataset.composerAttachmentId`);
    const draftRoot = load('paths.ts').userChatAttachmentDraftsDir(uid);
    const saved = fs.readdirSync(draftRoot).filter(name => name.startsWith('pdraft.')).find(name => {
      const dir = path.join(draftRoot, name);
      const binding = JSON.parse(fs.readFileSync(path.join(dir, '.personal-draft.json'), 'utf8'));
      if (binding.entries['report.txt']?.attachmentId !== selectedId) return false;
      assert.equal(binding.spaceId, id);
      assert.equal(fs.readFileSync(path.join(dir, 'report.txt'), 'utf8'), id === spaceId ? 'Amount 125.50' : 'Amount 970.00');
      return true;
    });
    assert.ok(saved);
    return selectedId;
  };
  const forBot = id => `[data-assistant-shell-id="${id}"]`;
  await setDraft('模板草稿');
  const firstAttachment = await pickFile(spaceId);
  // Navigation must keep the original write target, even with another
  // assistant and another writable space in the same directory.
  const assertDraftOwner = async () => {
    await selected(spaceId);
    assert.equal(await run(`${query(forBot(agent.agent_id))}.getAttribute('aria-current')`), 'page');
    assert.equal(await run(`${query(draft)}.value`), '模板草稿');
    assert.equal(await run(`${query(attachmentId)}.dataset.composerAttachmentId`), firstAttachment);
    assert.ok(await run(`Boolean(${query(scopedSkill)})`));
  };
  await click('[data-bot-sidebar-collapse]');
  await waitFor('collapsed sidebar retains keyboard focus', () => run(`
    document.activeElement === ${query('[data-bot-sidebar-expand][aria-expanded=false]')}`));
  await assertDraftOwner();
  await openBotModule(run, 'workspace');
  await waitFor('workspace module active', () => run(`Boolean(${query('[data-bot-module="workspace"]')})`));
  await click('[data-bot-settings-back]');
  await assertDraftOwner();
  await click('[data-bot-sidebar-expand]');
  await waitFor('expanded sidebar retains keyboard focus', () => run(`
    document.activeElement === ${query('[data-bot-sidebar-collapse][aria-expanded=true]')}`));
  await assertDraftOwner();
  await choose(composerScope, otherId);
  await selected(otherId);
  assert.equal(await run(`${query(draft)}.value === '' && !${query(attachmentId)} && !${query(scopedSkill)}`), true);
  await setDraft('对照草稿');
  const secondAttachment = await pickFile(otherId);
  assert.notEqual(firstAttachment, secondAttachment);
  for (const [id, text, file] of [[spaceId, '模板草稿', firstAttachment], [otherId, '对照草稿', secondAttachment]]) {
    await choose(composerScope, id);
    await selected(id);
    assert.deepEqual(await run(`[${query(draft)}.value, ${query(attachmentId)}.dataset.composerAttachmentId]`), [text, file]);
  }
  await choose(composerScope, 'all');
  await selected('all');
  await checkTarget('默认空间');
  await waitForText('.thread-history', '只属于此工作空间的历史内容');
  assert.equal(await run(`${query(draft)}.value === '' && !${query(attachmentId)} && !${query(scopedSkill)}`), true);
  await choose(composerScope, otherId);
  await selected(otherId);
  assert.deepEqual(await run(`[${query(draft)}.value, ${query(attachmentId)}.dataset.composerAttachmentId]`),
    ['对照草稿', secondAttachment]);
  await choose(composerScope, 'all');
  await selected('all');
  await click('[data-thread-panel-toggle="tasks"]');
  await click('[data-bot-detail-tab="history"]');
  await click(`[data-bot-detail-history-open="${cid}"]`);
  await waitForText('[data-thread-history-source]', '模板空间中的任务');
  const deletion = load('model/core-agent/delete-file-confirm.ts');
  const glossary = load('features/transcript-confirmation.ts');
  const owner = { userId: uid, cid, agentId: agent.agent_id };
  const assertReadOnly = async () => {
    await waitForText('.thread-history', '只属于此工作空间的历史内容');
    assert.equal(await run(`${query(draft)}.disabled && !${query('[data-thread-team-open]')}
      && !${query('[data-task-checkpoints], .task-form, [data-thread-execution-stop], [data-delete-request], [data-transcript-glossary-card]')}`), true);
  };
  await assertReadOnly();
  const pendingDelete = deletion.requestConfirmation('preview-only.txt', { ...owner, turn_id: 'preview-turn' });
  const pendingGlossary = await glossary.createGlossaryConfirmation({
    ...owner, text: '周航复核', docId: 'preview-fixture',
    items: [{ entryRef: 'term-1', wrong: '周航', correct: '周杭', action: 'replace', riskLevel: 'high',
      count: 1, context: '周航复核', ignoredCount: 0 }],
  });
  assert.equal(pendingGlossary.visible, false, 'read-only history must not acknowledge pending corrections');
  assert.equal(await deletion.waitForConfirmationVisible(pendingDelete, 150), false);
  await assertReadOnly();
  const restore = () => load('features/personal_bot_workspace.ts').restorePersonalBotWorkspace(uid, agent.agent_id);
  await waitFor('preview preserves the last writable space', async () => {
    const { position } = await restore();
    return position?.spaceId === otherId && !position.history;
  });
  // A fresh shell starts on Home. Re-enter the saved project explicitly,
  // without exposing the aggregate history to pending confirmation handlers.
  const reopenProject = async id => {
    await window.loadFile(rendererEntry);
    await waitFor('workspace navigation', () => run(`Boolean(${query('#bot-account-menu-trigger')})`));
    assert.equal((await restore()).position?.spaceId, id);
    await openBotModule(run, 'workspace');
    await click(`button[data-space-id="${id}"]`);
    await click(button('start-space-task'));
    await waitFor('original project still permits this assistant', () => run(
      `Boolean(${query('[data-workspace-task-assistant]')}?.querySelector(${JSON.stringify(`option[value="${agent.agent_id}"]`)}))`));
    await choose('[data-workspace-task-assistant]', agent.agent_id);
    await click(button('start-space-task-confirm'));
    await selected(id);
  };
  await reopenProject(otherId);
  assert.ok(await run(`!${query('[data-thread-history-source]')} && !${query('[data-thread-message-id="user-prose"]')}`));
  assert.equal(await deletion.waitForConfirmationVisible(pendingDelete, 150), false);
  await choose(composerScope, 'all');
  await selected('all');
  await click('[data-thread-panel-toggle="tasks"]');
  await click('[data-bot-detail-tab="history"]');
  await click(`[data-bot-detail-history-open="${cid}"]`);
  await waitForText('[data-thread-history-source]', '模板空间中的任务');
  assert.equal(await run(`${query(draft)}.getClientRects().length`), 0);
  await assertReadOnly();
  await click('[data-thread-history-close]');
  await selected('all');
  await waitFor('original timeline resumes confirmation cards', () => run(`Boolean(
    ${query('[data-delete-request] [data-delete-act="cancel"]:enabled')} && ${query('[data-transcript-glossary-card] [data-transcript-glossary-none]:enabled')})`));
  assert.equal(await deletion.waitForConfirmationVisible(pendingDelete), true);
  await click('[data-delete-act="cancel"]');
  await waitFor('original timeline can refuse deletion', () => run(`Boolean(${query('[data-delete-receipt="cancelled"]')})`));
  await click('[data-transcript-glossary-none]');
  await waitFor('original timeline can decline corrections', () => glossary.listPendingGlossaryConfirmations(uid, cid).length === 0);
  await checkTarget('默认空间');
  await click(forBot(peer.agent_id));
  await waitForText('#assistant-thread-title', '另一位助手');
  await defaultOnly();
  const selectOtherProject = async () => {
    await click(forBot(agent.agent_id));
    await selected('all');
    await checkTarget('默认空间');
    assert.equal(await run(`${query(draft)}.value === '' && !${query(attachmentId)}`), true);
    await choose(composerScope, otherId);
    await selected(otherId);
  };
  await selectOtherProject();
  await reopenProject(otherId);
  assert.equal(await run(`${query(draft)}.value === '' && !${query(attachmentId)}`), true);

  await setDraft('旧账号草稿');
  await pickFile(otherId);
  const users = load('features/users.ts');
  const otherUid = 'workspace-parity-other-account';
  users.activateUser(otherUid);
  const another = await load('features/agents.ts').createPersonalAssistantForUser(otherUid, { name: '不同账号' });
  await bots.addPersonalBotToShelf(otherUid, another.agent_id);
  window.webContents.send('hub-account:state-changed', { reason: 'signed_out' });
  await click(forBot(another.agent_id));
  await waitForText('#assistant-thread-title', '不同账号');
  await defaultOnly();
  assert.equal(await run(`${query(draft)}.value === '' && !${query(attachmentId)}`), true);
  users.activateUser(uid);
  window.webContents.send('hub-account:login-result', { result: 'success' });
  await selectOtherProject();
  assert.equal(await run(`${query(draft)}.value === '' && !${query(attachmentId)}`), true);

  const attachments = load('features/chat_attachments.ts');
  const binding = { assistantId: agent.agent_id, spaceId: otherId };
  const oldDraft = await attachments.createPersonalDraft(uid, binding);
  const uploaded = await attachments.uploadAttachment(uid, oldDraft.draftCid, 'report.txt', Buffer.from('Amount 970.00'));
  assert.ok(uploaded.ok);
  const stale = { ...oldDraft, ...binding, selected: [uploaded.info] };
  assert.ok((await attachments.verifyPersonalDraftSelection(uid, stale)).ok);
  await setDraft('撤权前的内容');
  await pickFile(otherId);
  // Revoke while the selector is still displaying a formerly authorized
  // project. A stale option must fail the host recheck, even with a draft.
  await choose(composerScope, 'all');
  await selected('all');
  assert.equal((await spaces.removeSpaceResource(uid, otherId, 'agent', agent.agent_id)).ok, true);
  assert.equal((await restore()).unavailable, true);
  assert.ok(await run(`Boolean(${query(composerScope)}.querySelector('option[value="${otherId}"]'))`));
  await choose(composerScope, otherId);
  await waitForText('[data-composer-unavailable]', '原空间已不可用');
  await assert.rejects(attachments.verifyPersonalDraftSelection(uid, stale), /outside the space|unavailable/);
  assert.equal(await run(`!${query(draft)} && !${query('[data-composer-send]')} && !${query(attachmentId)}`), true);
  await waitForText('.thread-history', '只属于此工作空间的历史内容');
  window.setContentSize(520, 760);
  await waitFor('narrow recovery', () => run('innerWidth <= 520'));
  assert.equal(await run(`${query(composerScope)}.getBoundingClientRect().right <= innerWidth`), true);
  await choose(composerScope, 'default');
  await selected('default');
  assert.equal(await run(`${query(draft)}.value === '' && !${query(attachmentId)} && !${query('[data-thread-team-open]')}`), true);
  const anchored = await run(`window.cogseed.invoke('personal_bot.remember_assistant',
    ${JSON.stringify({ assistantId: agent.agent_id, spaceId, conversationId: cid })})`);
  assert.equal(anchored.saved, true);
  fs.appendFileSync(messagesFile, JSON.stringify({
    id: 'summary-after-anchor', ts: '2026-12-02T00:00:00Z', from: agent.agent_id, run_summary: { status: 'done' },
  }) + '\n');
  await reopenProject(spaceId);
  await waitForText('.thread-history', '只属于此工作空间的历史内容');
  assert.equal(await run(`!${query('[data-thread-history-source]')} && !${query('[data-thread-message-id="summary-after-anchor"]')}
    && ${query(draft)}.getClientRects().length > 0`), true);
  window.setContentSize(1200, 850);
  // Interrupt between a committed segment and its final frame. Both actors
  // share the same turn label, opening paragraph and output basename.
  const replay = load('features/group_chat/turn-replay.ts');
  const bus = load('features/group_chat/bus.ts');
  const workspace = await load('features/group_chat/conv_workspace.ts').getConversationWorkspacePath(uid, cid);
  const prefix = '核对原始账本。'.repeat(120);
  const replies = [];
  for (const [actorId, suffix] of [[agent.agent_id, '金额为120'], [peer.agent_id, '金额为68']]) {
    const scope = { cid, actorId, turnId: 'shared-turn' };
    const first = replay.prepareSegment(replay.startReplay(scope), prefix, 0);
    const base = { uid, cid, fromActorId: actorId, forceTo: ['user'], turn_id: scope.turnId };
    await bus.enqueue({ ...base, text: first.text, seg: first.seg, messageId: first.messageId });
    const file = path.join(workspace, actorId, 'report.md');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, suffix);
    replies.push({ first, base, file, suffix, ...replay.segmentIdentity(first.next) });
  }
  const row = id => '[data-thread-message-id="' + id + '"]';
  await reopenProject(spaceId);
  for (const { first } of replies) await waitForText(row(first.messageId), prefix);
  for (const { first, base, file, suffix, seg, messageId } of replies) {
    const frame = prefix + '\n' + suffix;
    const text = replay.replayTail(first.next, prefix + frame, frame);
    const message = { ...base, seg, messageId, text, turn_end: true, produced: replay.uniqueProduced([file, file]) };
    await bus.enqueue(message);
    await bus.enqueue(message);
  }
  const checkReplies = async () => {
    const page = await run(`window.cogseed.invoke('personal_bot.thread_page',
      ${JSON.stringify({ assistantId: agent.agent_id, filter: { kind: 'current-space', spaceId } })})`);
    for (const { first, base, messageId, suffix, file } of replies) {
      await waitForText(row(messageId) + ' [data-thread-outputs]', 'report.md');
      const rows = page.items.filter(item => item.message?.id === messageId);
      assert.equal(rows.length, 1);
      assert.equal(rows[0].message.from, base.fromActorId);
      assert.deepEqual(rows[0].message.produced, [file]);
      for (const [id, text] of [[first.messageId, prefix], [messageId, suffix]]) {
        assert.deepEqual(await run(`[...document.querySelectorAll('${row(id)} .message-body')].map(el => el.textContent)`), [text]);
      }
      assert.equal(await run(`${query(row(messageId) + ' [data-thread-outputs] bdi')}.textContent`), 'report.md');
      assert.equal(await run(`${query(row(messageId))}.outerHTML.includes(${JSON.stringify(workspace)})`), false);
    }
  };
  await reopenProject(spaceId);
  await checkReplies();
  window.setContentSize(1200, 850);
  await waitFor('desktop navigation', () => run('innerWidth > 700'));
  await checkReplies();
  await click('[data-thread-panel-toggle="tasks"]');
  await click('[data-bot-detail-tab="artifacts"]');
  const cards = '[data-bot-artifact-id]';
  await waitFor('two distinct report files', () => run(`document.querySelectorAll('${cards}').length === 2`));
  const ids = await run(`Array.from(document.querySelectorAll('${cards}'), el => el.dataset.botArtifactId)`);
  assert.equal(new Set(ids).size, 2);
  const evidence = process.env.COGSEED_BOT_CHAT_LAYOUT_EVIDENCE;
  if (evidence) fs.writeFileSync(path.join(evidence, 'replay-files.png'), (await window.webContents.capturePage()).toPNG());
  for (const id of ids) {
    const { output } = await load('features/personal_bot_artifacts.ts').resolvePersonalBotArtifact(uid, {
      assistantId: agent.agent_id, spaceId, cid, id,
    });
    assert.ok(replies.some(reply => reply.file === output.path));
    await click('[data-bot-artifact-id="' + id + '"] [data-bot-artifact-action="open"]');
    await waitFor('open the exact output', () => opened.at(-1) === output.path);
  }
  assert.deepEqual(opened.slice(-2).sort(), replies.map(reply => reply.file).sort());
  await click('[data-thread-panel-close]');

  for (const reply of replies) {
    await click(row(reply.messageId) + ' [data-output-link]');
    await waitForText('[data-bot-artifact-preview] pre', reply.suffix);
    await click('[data-bot-artifact-close]');
  }
  const story = path.join(workspace, 'story.html');
  const source = '<!DOCTYPE html>\n<html><body>故事预览<script>window.badReply=true</script></body></html>';
  fs.writeFileSync(story, source);
  const storyTime = Date.now();
  const storyMessages = [
    { id: 'both-request', from: 'user', run_id: 'both', text: '生成文件并展示源码' },
    { id: 'both-output', from: agent.agent_id, run_id: 'both', text: '文件和源码如下：\n```html\n' + source + '\n```', produced: [story] },
    { id: 'file-request', from: 'user', run_id: 'clarify', text: '请生成 HTML 文件' },
    { id: 'file-question', from: agent.agent_id, run_id: 'clarify', text: '要写什么主题？' },
    { id: 'story-request', from: 'user', run_id: 'story', text: '讲故事' },
    { id: 'story-output', from: agent.agent_id, run_id: 'story', text: '已生成 `story.html`。\n```html\n' + source + '\n```\n仅作示例：fake.html。', produced: [story, story] },
  ];
  fs.appendFileSync(messagesFile, storyMessages.map((message, index) => JSON.stringify({ ...message,
    ts: new Date(storyTime + index).toISOString(), to: [message.from === 'user' ? agent.agent_id : 'user'] })).join('\n') + '\n');
  await reopenProject(spaceId);
  const storyRow = row('story-output');
  const link = storyRow + ' .message-body [data-output-link]';
  const more = storyRow + ' [data-output-more]';
  const bothRow = row('both-output');
  const toggle = bothRow + ' [data-reply-code] [aria-expanded]';
  const code = bothRow + ' [data-reply-code] pre';
  const option = action => `[data-output-action="${action}"]`;
  await waitForText(link, 'story.html');
  await waitFor('matching source hidden only on a file-only request', () => run(`!${query(storyRow + ' [data-reply-code]')} && !!${query(code)}`));
  await waitFor('short names stay on one line', () => run(`Array.from(document.querySelectorAll('[data-output-link] .ui-button__label')).every(label => {
    const range = document.createRange();
    range.selectNodeContents(label);
    return range.getClientRects().length === 1;
  })`));
  await run(`${query(storyRow)}.scrollIntoView({block:'center'}); Object.defineProperty(navigator, 'clipboard', {
    value: {writeText: async value => {window.replyCopy = value;}} });`);
  assert.equal(await run(`document.querySelectorAll('${storyRow} [data-output-link]').length`), 1);
  assert.ok(await run(`${query(code)}.hidden && !${query(code)}.textContent && !window.badReply && ${query(storyRow)}.innerText.includes('fake.html')`));
  if (evidence) fs.writeFileSync(path.join(evidence, 'thread-output-collapsed.png'), (await window.webContents.capturePage()).toPNG());
  await click(toggle);
  await waitForText(code, '故事预览');
  assert.equal(await run(`${query(code)}.textContent`), source);
  assert.ok(await run(`!${query(code)}.querySelector('script') && !window.badReply`));
  await click(bothRow + ' [data-reply-copy]');
  await waitFor('only source goes to clipboard', () => run(`window.replyCopy === ${JSON.stringify(source)}`));
  await click(toggle);
  const paint = () => run('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
  const context = async (clientX, clientY) => {
    await paint();
    const point = await run(`(() => {
      const rect = ${query(link)}.getBoundingClientRect();
      return [Math.floor(rect.right - 8), Math.floor(rect.top + 10)];
    })()`);
    if (clientX === undefined) {
      for (const type of ['mouseDown', 'mouseUp']) window.webContents.sendInputEvent({ type, button: 'right',
        x: point[0], y: point[1], clickCount: 1 });
      return point;
    }
    await run(`${query(link)}.dispatchEvent(new MouseEvent('contextmenu',
      {bubbles:true,cancelable:true,button:2,clientX:${clientX},clientY:${clientY}}))`);
    return [clientX, clientY];
  };
  const [menuLeft, menuTop] = await context();
  await waitFor('browser first and menu positioned at the pointer', () => run(`(() => {
    const rect = document.querySelector('.thread-output-options:popover-open')?.getBoundingClientRect();
    return rect?.left === ${menuLeft} && rect.top === ${menuTop} && document.activeElement === ${query(option('browser'))};
  })()`));
  await paint();
  if (evidence) fs.writeFileSync(path.join(evidence, 'thread-output.png'), (await window.webContents.capturePage()).toPNG());
  await run(`document.activeElement.dispatchEvent(new KeyboardEvent('keydown',{key:'ArrowDown', bubbles:true, cancelable:true}))`);
  assert.ok(await run(`document.activeElement === ${query(option('preview'))}`));
  await run(`document.activeElement.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape', bubbles:true, cancelable:true}))`);
  await waitFor('Escape focuses the file', () => run(`document.activeElement === ${query(link)} && !${query(option('browser'))}`));
  await context();
  await waitFor('right click stays open after mouse up', () => run(`!!${query(option('browser'))}`));
  await run(`document.body.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }))`);
  await waitFor('outside click closes the menu', () => run(`!${query(option('browser'))}`));
  const hasBrowserLookup = ['darwin', 'win32'].includes(process.platform);
  let browserLookups = 0;
  if (hasBrowserLookup) app.getApplicationInfoForProtocol = async url => {
    assert.equal(new URL(url).protocol, 'https:');
    browserLookups++;
    throw new Error('No default browser in isolated profile');
  };
  await click(link);
  if (hasBrowserLookup) {
    await waitForText(storyRow + ' [role="alert"]', tables.zh['rendererNext.reply.browserFailed']);
    assert.equal(browserLookups, 1);
    assert.ok(!opened.includes(story));
  } else await waitFor('default HTML handler', () => opened.includes(story));
  assert.ok(!previews.includes(story));
  await waitFor('browser failure restores focus to the link', () => run(`document.activeElement === ${query(link)}`));
  await run(`document.activeElement.dispatchEvent(new KeyboardEvent('keydown',{key:'F10',shiftKey:true,bubbles:true,cancelable:true}))`);
  await click(option('preview'));
  await waitFor('sandboxed in-app HTML preview', () => previews.includes(story));
  assert.equal(await run(`${query('[data-bot-artifact-preview] iframe')}.getAttribute('sandbox')`), '');
  await click('[data-bot-artifact-close]');
  await waitFor('preview returns focus to its file link', () => run(`document.activeElement === ${query(link)}`));
  await context();
  await click(option('copyPath'));
  await waitFor('copy validated path', () => copied.at(-1) === story);
  await click(more);
  await click(option('copyContent'));
  await waitFor('copy validated file contents', () => copied.at(-1) === source);
  await click(more);
  await click(option('reveal'));
  await waitFor('reveal exact HTML path', () => revealed.at(-1) === story);
  const savedStory = path.join(profile, 'story-export.html');
  dialog.showSaveDialog = async () => ({ canceled: false, filePath: savedStory });
  await click(more);
  await click(option('download'));
  await waitFor('save as keeps source bytes', () => fs.existsSync(savedStory) && fs.readFileSync(savedStory, 'utf8') === source);
  window.setContentSize(520, 760);
  await waitFor('narrow conversation', () => run(`innerWidth <= 520 && ${query(link)}.getClientRects().length`));
  await run(`${query(link)}.scrollIntoView({block:'center'})`);
  await context(519, 759);
  await waitFor('menu fits narrow conversation', () => run(`(() => {
    const rect = document.querySelector('.thread-output-options:popover-open')?.getBoundingClientRect();
    return rect && rect.left >= 0 && rect.right <= innerWidth && rect.top >= 0 && rect.bottom <= innerHeight;
  })()`));
  if (evidence) fs.writeFileSync(path.join(evidence, 'thread-output-narrow.png'), (await window.webContents.capturePage()).toPNG());
  fs.unlinkSync(story);
  await click(option('preview'));
  await waitForText(storyRow + ' [role="alert"]', tables.zh['rendererNext.reply.actionFailed']);
  await waitFor('source remains recoverable after a failed file action', () => run(`Boolean(${query(storyRow + ' [data-reply-code]')})`));
  fs.writeFileSync(story, source);
  await click(more);
  await click(option('preview'));
  await click('[data-bot-artifact-close]');
  await waitFor('menu preview returns focus to the more button', () => run(`document.activeElement === ${query(more)}`));
  window.setContentSize(1200, 850);
  await waitFor('desktop restored', () => run('innerWidth > 700'));

  await openBotModule(run, 'workspace');
  await click(button('from-template'));
  window.setContentSize(520, 760);
  await waitFor('narrow workspace template viewport', () => run('innerWidth <= 520'));
  assert.equal(await run(`(() => {
    const picker = ${query('.workspace-template-picker')};
    const rect = picker.getBoundingClientRect();
    return picker.scrollWidth <= picker.clientWidth + 1 && rect.left >= 0 && rect.right <= innerWidth;
  })()`), true);
  await click(button('hub-template-' + hubSnapshot.content_id));
  await waitFor('versioned Hub workspace template reviewed', () => run(`Boolean(${query('[data-workspace-dependencies] [data-dependency-state=ready]')})`));
  assert.equal(await run(`${query(input)}.value`), '平台学习空间');
  await click(advanced);
  assert.equal(await run(`${query('[data-workspace-instructions]')}.value`), '本周复盘【学习主题】');
  const connect = '[data-workspace-dependencies] [data-connector-connect="github"]';
  await fill('[data-workspace-instructions]', '保留这段草稿');
  await click(connect);
  await click('[data-connector-cancel]');
  await waitFor('authorization cancelled', () => run('Boolean(' + query('[data-connector-notice=cancelled]') + ')'));
  assert.equal(await run(query('[data-workspace-instructions]') + '.value'), '保留这段草稿');
  assert.equal(await run(query(save) + '.disabled'), true);
  // A synthetic connection established outside the dialog becomes available on explicit review.
  await load('features/connectors/registry.ts').upsert(uid, {
    id: 'github', display_name: 'GitHub', status: { kind: 'connected', since: 1 },
    oauth_grant: { access_token: 'fixture', scopes: [], expires_at: null, token_type: 'Bearer' },
    enabled_subtools: null, tools_cache: [], tools_cached_at: 1,
    created_at: new Date().toISOString(), updated_at: new Date().toISOString(),
  });
  await click(button('refresh-dependencies'));
  await click(save);
  await waitForText('[data-space-detail]', '平台学习模板 · 1.2.3');
  const hubSpace = (await spaces.listSpaces(uid)).find(row => row.name === '平台学习空间');
  assert.equal(hubSpace.primary_template_id, 'student');
  assert.deepEqual(catalogRequests.filter(row => row.action !== 'list'), [
    { action: 'detail', request: { content_id: hubSnapshot.content_id } },
    { action: 'content', request: { content_id: hubSnapshot.content_id, version: hubSnapshot.version } },
  ]);
  const origin = await spaces.readSpaceOrigin(uid, hubSpace.space_id);
  assert.equal(origin.template_id, hubSnapshot.content_id);
  assert.equal(origin.version, hubSnapshot.version);
  process.stdout.write('workspace parity passed\n');
}).then(() => finish(0), error => {
  process.stderr.write(String(error.stack || error) + '\n');
  finish(1);
});

function finish(code) {
  if (window && !window.isDestroyed()) window.destroy();
  fs.rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  app.exit(code);
}
