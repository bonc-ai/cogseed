const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { openBotModule } = require('./bot-workbench-nav.cjs');

module.exports = async function checkDesktopRepairs({ window, entry, load, run, check }) {
  const owner = (await load('features/users.ts').getOrCreateSelfUser()).user_id;
  const assistant = await load('features/agents.ts').createPersonalAssistantForUser(owner, { name: '配置复验助手' });
  await load('features/personal_bot.ts').addPersonalBotToShelf(owner, assistant.agent_id);
  const conversation = await load('features/chats.ts').createConversation(owner, {
    title: '配置复验会话', personalBotAgentId: assistant.agent_id, agentId: assistant.agent_id,
  });
  const sourceId = 'settings-original-source';
  const messages = load('util/project-layout.ts').conversationMessageFile(owner, conversation.conversation_id, null);
  fs.writeFileSync(messages, JSON.stringify({ id: sourceId, ts: new Date().toISOString(), from: 'user',
    to: [assistant.agent_id], text: '同一会话的合成原消息' }) + '\n');
  const seen = selector => run('Boolean(document.querySelector(' + JSON.stringify(selector) + '))');
  const click = async selector => {
    await check('available control: ' + selector, () => seen(selector + ':not(:disabled)'));
    await run('document.querySelector(' + JSON.stringify(selector) + ').click()');
  };
  const set = (selector, value) => run('(() => {const e=document.querySelector(' + JSON.stringify(selector)
    + '); Object.getOwnPropertyDescriptor(Object.getPrototypeOf(e),"value").set.call(e,' + JSON.stringify(value)
    + '); for (const type of ["input","change"]) e.dispatchEvent(new Event(type,{bubbles:true}));})()');
  const invoke = (channel, payload = {}) => run('window.cogseed.invoke(' + JSON.stringify(channel) + ',' + JSON.stringify(payload) + ')');
  const entries = async () => (await invoke('auth.listEntries', { includeUnavailable: true })).entries;
  const picker = '[data-bot-model-picker] select';
  const pickerState = () => run(`(() => {
    const select = document.querySelector(${JSON.stringify(picker)});
    return { values: [...select.options].map(option => option.value), labels: [...select.options].map(option => option.text),
      label: select.closest('label').querySelector('.bot-model-field').textContent, value: select.value,
      description: select.getAttribute('aria-description'), disabled: select.disabled };
  })()`);
  const input = '[data-composer-input]';
  const draft = '同一会话的合成草稿，暂不发送';
  window.setContentSize(1280, 820);
  await window.loadFile(entry);
  const assistantSelector = '[data-assistant-shell-id="' + assistant.agent_id + '"]';
  await check('assistant for model refresh', () => seen(assistantSelector));
  await click(assistantSelector);
  await check('original fixture message', () => seen('[data-thread-message-id="' + sourceId + '"]'));
  await set(input, draft);
  await check('model starts unconfigured', async () => (await pickerState()).label.includes('未配置'));
  assert.ok(await seen('[data-bot-configure-model]'));
  assert.ok(await seen('[data-composer-send]:disabled'));
  await run('window.originalModelComposer = document.querySelector("[data-composer-input]")');

  const configuration = '[data-bot-settings-panel="configuration"]';
  const form = configuration + ' .desktop-settings-form';
  const openSettings = async () => {
    await openBotModule(run, 'settings');
    await click('[data-bot-settings-tab="configuration"]');
    await check('model settings are available', () => seen(form + ' select option[value="deepseek"]'));
  };
  const back = async () => {
    await click('[data-bot-settings-back]');
    assert.ok(await run('window.originalModelComposer === document.querySelector("[data-composer-input]")'));
    assert.equal(await run('document.querySelector("[data-composer-input]").value'), draft);
  };
  const [first, second] = (await invoke('auth.listModels', { provider: 'deepseek' })).models.slice(0, 2);
  const activate = async model => {
    if (model === first) {
      await click('[data-bot-configure-model]');
      await check('setup links directly to the model configuration', () => seen(form + ' select option[value="deepseek"]'));
    } else {
      await click('[data-bot-model-settings]');
      await check('footer shortcut opens configuration', () => seen(form + ' select option[value="deepseek"]'));
      await click('[data-bot-settings-tab="general"]');
      await check('general settings panel', () => seen('[data-bot-settings-panel="general"]'));
      await click('[data-bot-model-settings]');
      await check('shortcut follows the selected tab', () => seen(form + ' select option[value="deepseek"]'));
    }
    await set(form + ' select', 'deepseek');
    const option = 'option[value="' + model.id + '"]';
    await check('listed model ' + model.id, () => seen(form + ' select ' + option));
    await set(form + ' select:has(' + option + ')', model.id);
    await set(form + ' input[type="password"]', 'isolated-fixture-key');
    await click(form + ' button[type="submit"]');
    await check('authorized model persisted', async () => (await entries()).some(row => row.model === model.id));
    await back();
    await check('authorized model appears in the existing composer', async () =>
      (await pickerState()).values.includes(JSON.stringify(['deepseek', model.id])));
    assert.equal(await seen('[data-bot-configure-model]'), false);
    assert.ok(await seen('[data-composer-send]:not(:disabled)'));
  };
  await activate(first);
  await activate(second);
  const models = [first, second];
  const clickedSettingsAction = (model, action) => run('(() => { const row=[...document.querySelectorAll('
    + JSON.stringify(configuration + ' .desktop-settings-row')
    + ')].find(r=>r.querySelector("strong")?.textContent.endsWith(' + JSON.stringify(' · ' + model.name)
    + '));const button=row?.querySelector(' + JSON.stringify(action)
    + '); if(!button || button.disabled)return false;button.click();return true;})()');
  const activeDefault = (await entries())[0].model;
  const nextDefault = models.find(model => model.id !== activeDefault);
  await openSettings();
  await check('make default action', () => clickedSettingsAction(nextDefault, '.desktop-settings-actions button:not(.desktop-settings-danger)'));
  await check('new default persisted', async () => (await entries())[0].model === nextDefault.id);
  await back();
  await check('new default is first in original picker', async () =>
    (await pickerState()).values[1] === JSON.stringify(['deepseek', nextDefault.id]));
  const following = await pickerState();
  assert.equal(following.value, '');
  assert.equal(following.label, nextDefault.name);
  assert.equal(following.description, nextDefault.name);
  assert.deepEqual(following.labels.slice(0, 2), ['跟随默认配置', nextDefault.name]);
  assert.equal(following.labels.filter(label => label.includes(nextDefault.name)).length, 1);
  await set(picker, JSON.stringify(['deepseek', nextDefault.id]));
  await check('pinning the default model keeps its name but no longer follows settings', async () => {
    const fixed = await pickerState();
    return fixed.value === JSON.stringify(['deepseek', nextDefault.id]) && fixed.label === nextDefault.name && !fixed.description;
  });
  await openSettings();
  for (const model of [models.find(model => model.id === activeDefault), nextDefault]) {
    await check('model removal control', () => clickedSettingsAction(model, '.desktop-settings-danger'));
    await check('removal confirmation', () => seen('[data-settings-confirm-cancel] + button'));
    await click('[data-settings-confirm-cancel] + button');
    await check('model removed from durable config', async () => !(await entries()).some(row => row.model === model.id));
  }
  await back();
  await check('last removal clears stale choices and selection', async () => {
    const state = await pickerState();
    return state.disabled && state.value === '' && state.values.length === 1 && state.label.includes('未配置');
  });
  assert.ok(await seen('[data-bot-configure-model]'));
  assert.equal(await seen('[data-bot-new-session], [data-bot-recent], [data-composer-target-space], .assistant-sidebar [data-bot-space-add]'), false);
  assert.ok(await seen('[data-bot-create-open]'));
  await click('[data-thread-panel-toggle="tasks"]');
  assert.ok(await seen('#assistant-thread-panel [data-bot-space-add]'));
  await click('[data-bot-detail-tab="history"]');
  const historyEntry = `[data-bot-detail-history-open="${conversation.conversation_id}"]`;
  await click(historyEntry);
  await check('history stays read only', () => seen('[data-thread-history-source] ~ .thread-history [data-thread-message-id="' + sourceId + '"]'));
  assert.ok(await seen('#react-composer-form[hidden]'));
  await click('[data-thread-history-close]');
  await check('return to original draft and history control', () => run(
    'document.querySelector("#react-composer-form:not([hidden]) [data-composer-input]")?.value === ' + JSON.stringify(draft)
    + ' && document.activeElement === document.querySelector(' + JSON.stringify(historyEntry) + ')'));
  await click('[data-thread-panel-close]');
  assert.equal((await load('features/personal_bot.ts').listPersonalBotSessions(owner, assistant.agent_id)).length, 1);

  const library = load('features/contexts.ts').libraryRootAbsForUser(owner);
  const folder = 'PreviewAcceptance';
  const dir = path.join(library, folder);
  fs.mkdirSync(dir, { recursive: true });
  const oldRich = '<h2>旧笔记标题</h2><p>正文</p><ul><li><strong>重点</strong></li></ul><script>throw Error("preview")</script>';
  const plain = '保持原样：  两个空格\n第二行\n';
  fs.writeFileSync(path.join(dir, 'Old.md'), oldRich);
  fs.writeFileSync(path.join(dir, 'Plain.txt'), plain);
  fs.writeFileSync(path.join(dir, 'Ordinary.md'), '# Markdown\n\n- **重点**\n\n```html\n<p>样例</p>\n```');
  await openBotModule(run, 'kb');
  const folderButton = 'button[data-kb-dir-path="' + folder + '"]';
  await check('real knowledge tree', () => seen(folderButton));
  assert.equal(await seen('[data-kb-graph-review]'), false);
  assert.equal(await run('document.querySelectorAll(".assistant-sidebar [aria-current=page]").length'), 1);
  assert.ok(await seen('.bot-account-panel [data-chip-action="kb"][aria-current="page"]'));
  await click('[data-bot-back-thread]');
  await check('module back returns to the original draft', () => run('document.querySelector("[data-composer-input]")?.value === ' + JSON.stringify(draft)));
  assert.equal(await run('document.querySelector("[data-composer-input]").value'), draft);
  await openBotModule(run, 'kb');
  await check('knowledge tree restored', () => seen(folderButton));
  const refresh = await run('document.querySelector("[data-kb-refresh]").getAttribute("aria-label")');
  assert.equal(refresh, '刷新知识库');
  await click('[data-kb-tab="notes"]');
  await check('note editor opens', () => seen('[data-kb-note-create]'));
  await click('[data-kb-note-create]');
  await set('[data-kb-note-title]', 'New');
  await click('[data-kb-note-confirm]');
  await check('note editor is editable', () => seen('[data-kb-note-editor][contenteditable="true"]'));
  await run('(() => {const e=document.querySelector("[data-kb-note-editor]");e.focus();document.execCommand("selectAll");document.execCommand("insertHTML",false,"<h2>新笔记标题</h2><p>正文</p><ul><li><strong>重点</strong></li></ul>");})()');
  await click('[data-kb-note-save]');
  await check('rich note saved and unlocked', async () => await seen('[data-kb-note-archive]:not(:disabled)')
    && fs.readFileSync(path.join(library, 'notes/New.md'), 'utf8').includes('<strong>重点</strong>'));
  await click('[data-kb-note-archive]');
  await check('archive destination', () => seen('[data-kb-note-destination] option[value="personal:' + folder + '"]'));
  await set('[data-kb-note-destination]', 'personal:' + folder);
  await click('[data-kb-note-confirm]');
  await check('note archived and original moved', () => fs.existsSync(path.join(dir, 'New.md')) && !fs.existsSync(path.join(library, 'notes/New.md')));
  await click('[data-kb-tab="library"]');
  await check('library folder visible', () => seen(folderButton));
  await click(folderButton);
  const viewer = '[data-kb-viewer-content]';
  const openFile = async name => {
    await click('[data-kb-file-path="' + folder + '/' + name + '"]');
    await check('read file ' + name, () => seen(viewer));
  };
  for (const file of ['New.md', 'Old.md', 'Ordinary.md']) {
    await openFile(file);
    assert.ok(await seen(viewer + ' :is(h1,h2)'));
    assert.ok(await seen(viewer + ' strong'));
    assert.equal(await seen(viewer + ' script'), false);
    if (file === 'Ordinary.md') assert.equal(await run('document.querySelector("[data-kb-viewer-content] code").textContent'), '<p>样例</p>');
    await click('[data-kb-viewer-toggle]');
    assert.equal(await run('document.querySelector("[data-kb-viewer-content]").textContent'), fs.readFileSync(path.join(dir, file), 'utf8'));
  }
  await openFile('Plain.txt');
  assert.equal(await run('document.querySelector("[data-kb-viewer-content]").textContent'), plain);
  assert.equal(await seen('[data-kb-viewer-toggle]'), false);
};
