const { app, BrowserWindow, dialog, ipcMain, session, shell } = require('electron');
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
const confirm = confirmation + ' .contacts-dialog-actions .primary-button';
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

  await click(button('edit-space'));
  await click(button('pick-directory'));
  await click(confirm);
  await click('dialog[open] .workspace-setup-fields summary');
  await click(`input[name="extra_skills"][value="${skill.id}"]`);
  await click(`input[name="extra_agents"][value="${agent.agent_id}"]`);
  await fill('[data-workspace-instructions]', '空间设置已更新');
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
  const messagesFile = load('util/project-layout.ts').conversationMessageFile(uid, cid, conversation.project_id ?? null);
  fs.writeFileSync(messagesFile, JSON.stringify({
    id: 'workspace-task-message', ts: '2026-12-01T00:00:00Z', from: 'user', to: [agent.agent_id], text: '只属于此工作空间的历史内容',
  }) + '\n');
  const artifact = path.join(load('paths.ts').spaceContentDir(uid, spaceId), 'imports', 'seed-output.txt');
  fs.mkdirSync(path.dirname(artifact), { recursive: true });
  fs.writeFileSync(artifact, 'Synthetic space artifact');
  const inside = await seedAsset(spaceId, 'inside', 'Only this space asset belongs here');
  const outside = await seedAsset(other.space.space_id, 'outside', 'Other space asset must stay out');

  await click(`button[data-space-id="${spaceId}"]`);
  await click(button('open-space-task'));
  await waitForText('dialog[open]', '只属于此工作空间的历史内容');
  await click(button('close-task-history'));
  await click('[data-workspace-tab="artifacts"]');
  await click(button('open-space-artifact'));
  await waitFor('artifact opened through validated host path', () => opened.includes(artifact));
  await click('[data-workspace-tab="assets"]');
  await click(button('open-space-asset'));
  await waitForText('dialog[open]', 'Only this space asset belongs here');
  assert.doesNotMatch(await run(`${query('[data-space-detail]')}.textContent`), /outside/);
  await click(button('close-space-asset'));

  const privateId = await seedAsset(spaceId, 'private', 'Only its owner may read this', 'owner_only');
  const attach = assetId => run(`window.cogseed.invoke('recall.projections.attachToConversation',
    ${JSON.stringify({ conversationId: cid, agentId: agent.agent_id, assetId })}).catch(() => ({ ok: false }))`);
  for (const rejected of [privateId, outside, 'md-rule:invalid:../bad']) {
    assert.equal((await attach(rejected)).ok, false, 'ineligible projection must not be attached: ' + rejected);
  }
  const attached = await attach(inside);
  assert.equal(attached.ok, true, JSON.stringify(attached));
  assert.deepEqual(attached.projection.assetIds, [inside]);

  const fallback = 'Preload candidates: 1; add or remove as needed.';
  const sidecar = { projectionId: attached.projection.id, presentation: 'sidecar' };
  for (const row of [
    { id: 'user-prose', from: 'user', text: fallback },
    { id: 'citation-sidecar', from: 'commander', text: fallback, recall_projection_card: sidecar,
      recall_citations: [{ asset_id: inside, title: '已引用的空间资料', home: 'ontology' }] },
  ]) fs.appendFileSync(messagesFile, JSON.stringify({ ...row, ts: '2026-12-01T00:01:00Z' }) + '\n');
  const assertProjection = async () => {
    await waitForText('[data-thread-message-id="user-prose"]', fallback);
    await waitForText('[data-thread-message-id="citation-sidecar"] [data-thread-recall-card]', '已引用的空间资料');
    assert.equal(await run(`Boolean(${query('[data-thread-message-id="' + attached.msg.id + '"]')})`), false);
    assert.equal(await run(`Boolean(${query('[data-thread-message-id="citation-sidecar"] .message-body')})`), false);
  };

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
  const target = '[data-composer-send-target]';
  const selected = id => waitFor('validated space ' + id, () => run(`
    ${query(composerScope)}?.value === ${JSON.stringify(id)} && ${query(draft)}?.disabled === false`));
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
  await waitForText(target, '对照空间');
  await waitForText('.thread-history', '只属于此工作空间的历史内容');
  await assertProjection();
  assert.equal(await run(`${query(attachmentId)}.dataset.composerAttachmentId`), secondAttachment);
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
  await waitFor('preview persisted separately from send target', async () => {
    const { position } = await restore();
    return position?.spaceId === otherId && position.history?.conversation_id === cid && position.allHistory;
  });
  await window.loadFile(rendererEntry);
  await waitForText('[data-thread-history-source]', '模板空间中的任务');
  assert.equal(await run(`${query(draft)}.getClientRects().length`), 0);
  await assertReadOnly();
  assert.equal(await deletion.waitForConfirmationVisible(pendingDelete, 150), false);
  await click('[data-thread-history-close]');
  await selected('all');
  await waitFor('original timeline resumes confirmation cards', () => run(`Boolean(
    ${query('[data-delete-request] [data-delete-act="cancel"]:enabled')} && ${query('[data-transcript-glossary-card] [data-transcript-glossary-none]:enabled')})`));
  assert.equal(await deletion.waitForConfirmationVisible(pendingDelete), true);
  await click('[data-delete-act="cancel"]');
  await waitFor('original timeline can refuse deletion', () => run(`Boolean(${query('[data-delete-receipt="cancelled"]')})`));
  await click('[data-transcript-glossary-none]');
  await waitFor('original timeline can decline corrections', () => glossary.listPendingGlossaryConfirmations(uid, cid).length === 0);
  await waitForText(target, '对照空间');
  await click(forBot(peer.agent_id));
  await waitForText('#assistant-thread-title', '另一位助手');
  await selected('all');
  assert.equal(await run(`${query(target)}.dataset.composerSendTarget`), 'default');
  await click(forBot(agent.agent_id));
  await selected(otherId);
  await window.loadFile(rendererEntry);
  await selected(otherId);
  assert.equal(await run(`${query(draft)}.value === '' && !${query(attachmentId)}`), true);

  await setDraft('旧账号草稿');
  await pickFile(otherId);
  const users = load('features/users.ts');
  const otherUid = 'workspace-parity-other-account';
  users.activateUser(otherUid);
  const another = await load('features/agents.ts').createPersonalAssistantForUser(otherUid, { name: '不同账号' });
  await bots.addPersonalBotToShelf(otherUid, another.agent_id);
  window.webContents.send('hub-account:state-changed', { reason: 'signed_out' });
  await waitForText('#assistant-thread-title', '不同账号');
  await selected('all');
  assert.equal(await run(`${query(draft)}.value === '' && !${query(attachmentId)}`), true);
  users.activateUser(uid);
  window.webContents.send('hub-account:login-result', { result: 'success' });
  await selected(otherId);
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
  await click(forBot(peer.agent_id));
  await selected('all');
  assert.equal((await spaces.removeSpaceResource(uid, otherId, 'agent', agent.agent_id)).ok, true);
  await click(forBot(agent.agent_id));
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
  await window.loadFile(rendererEntry);
  await selected(spaceId);
  await waitForText('.thread-history', '只属于此工作空间的历史内容');
  await assertProjection();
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
  await window.loadFile(rendererEntry);
  await selected(spaceId);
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
  await window.loadFile(rendererEntry);
  await selected(spaceId);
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
