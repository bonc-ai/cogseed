import { describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as vm from 'node:vm';
import ts from 'typescript';

const root = path.join(__dirname, '../..');
const source = fs.readFileSync(path.join(root, 'src/renderer/modules/conversation.js'), 'utf8');
const parsed = ts.createSourceFile('conversation.js', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
const functions = [
  '_syncRecipientFromMembers', '_onRecipientChanged', '_normRecipient', '_activeRecipient', 'getChatRecipient', 'setChatRecipient',
  '_normExecOverride', '_activeExecOverride', 'getExecOverride', 'setExecOverride',
  '_clonePendingSubmitDraft', '_getQuotes', '_chatAttachList', '_a2aAttachmentStateSignature',
  '_chatAttachSet', '_chatAttachReplaceByTempId', '_chatAttachPrepareUploadFiles',
  '_chatAttachUpload', '_chatAttachPickAndUpload', '_chatAttachImportDropped',
  '_chatAttachImportPaths', '_chatAttachRemove', '_chatAttachClear', '_chatAttachRefreshFromServer',
  '_chatAttachExtOf', '_chatAttachKindFromExt', '_chatMediaUrl',
  '_addReadyDraftAttachment', 'switchNewTaskDraftContext', 'onEnterNewChatView', '_transferNewChatRecipientTo',
];

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

function harness(initialUserId = 'user-1') {
  const storage = new Map<string, string>();
  const listeners = new Map<string, Array<(event: any) => void>>();
  const input = { value: '', selectionStart: 0, selectionEnd: 0, selectionDirection: 'none',
    setSelectionRange(start: number, end: number, direction = 'none') {
      this.selectionStart = start; this.selectionEnd = end; this.selectionDirection = direction;
    },
  };
  let space = '';
  const apiFetch = vi.fn(async (..._args: any[]): Promise<any> => ({ json: async () => ({ ok: true, items: [] }) }));
  const invoke = vi.fn(async (..._args: any[]): Promise<any> => ({ ok: true, items: [] }));
  const context: any = {
    currentUserId: initialUserId, currentCid: 'old-conversation', agents: [{ agent_id: 'bot-a', name: 'A' }], conversations: [],
    document: { getElementById: (id: string) => id === 'new-chat-input' ? input : null },
    localStorage: { getItem: (key: string) => storage.get(key) || null,
      setItem: (key: string, value: string) => storage.set(key, value), removeItem: (key: string) => storage.delete(key) },
    CustomEvent: class { detail: any; constructor(public type: string, options: any) { this.detail = options.detail; } },
    apiFetch, performance, URL, Promise, Map, Set, Date, Math,
    _convLog: { info: vi.fn(), warn: vi.fn() },
    _refreshEmptyStateAll: vi.fn(), _initEmptyStateScenarios: vi.fn(),
    t: (key: string) => key, uiAlert: vi.fn(), autoGrow: vi.fn(),
    _convTrackClick: vi.fn(), _convTrackEvent: vi.fn(),
    _chatAttachPayload: vi.fn(() => ({})), _chatAttachTargetOf: vi.fn(() => 'new-chat'),
    _chatAttachSha256: vi.fn(async () => 'digest'), _chatAttachDeleteItemFile: vi.fn(async () => undefined),
    _chatAttachRenderChips: vi.fn(), _renderQuotePreview: vi.fn(), _renderRecipientChip: vi.fn(),
    _onRecipientChanged: vi.fn(), _saveRecipientMap: vi.fn(), _saveExecOverrideMap: vi.fn(),
    _rememberRecipientDraftPick: vi.fn(),
    _markA2AComposerChanged: vi.fn(), _markA2ASurfaceChanged: vi.fn(), _persistQuoteDraft: vi.fn(),
    getChatRichComposerSelection: vi.fn(() => ({ start: input.selectionStart, end: input.selectionEnd })),
    syncChatRichComposerFromTextarea: vi.fn(), syncChatRichComposerHeight: vi.fn(),
    window: {
      dispatchEvent: vi.fn((event: any) => { for (const listener of listeners.get(event.type) || []) listener(event); }),
      addEventListener: (type: string, listener: (event: any) => void) => {
        listeners.set(type, [...(listeners.get(type) || []), listener]);
      }, refreshExecConfigChip: vi.fn(),
      getNewChatSpaceId: () => space,
      setNewChatSpaceId: vi.fn((value: string | null) => { space = value || ''; }),
      cogseed: { invoke, importDroppedAttachments: vi.fn(async () => ({ ok: true, items: [] })) },
    },
  };
  context.window.window = context.window;
  vm.createContext(context);
  vm.runInContext(`
    const DRAFT_CID = 'main_chat';
    const CHAT_ATTACH_ACCEPT = ['.txt']; const CHAT_IMAGE_EXTS = []; const CHAT_VIDEO_EXTS = []; const CHAT_AUDIO_EXTS = [];
    const _COMMANDER = {kind:'commander',id:'',name:''};
    let _newChatRecipient = {..._COMMANDER}; let _newChatExecOverride = null;
    let _pendingNewChatRecipient = null; let _cliFallbackApplied = '';
    const _recipientByCid = {'old-conversation': {kind:'agent',id:'old-agent'}};
    const _pendingFloorResetByCid = new Set(); const _serverFloorByCid = new Map();
    const _execOverrideByCid = {'old-conversation': {model:'old-model'}};
    const _autoRecipientByCid = new Map(); const _quotesByCid = new Map([['old-conversation', [{text:'old quote'}]]]);
    const _chatAttachments = new Map([['old-conversation', [{name:'old.txt'}]]]);
  `, context);
  const blockStart = source.indexOf('// New-task draft contexts');
  const blockEnd = source.indexOf('// End new-task draft contexts');
  if (blockStart >= 0 && blockEnd > blockStart) vm.runInContext(source.slice(blockStart, blockEnd), context);
  for (const statement of parsed.statements) {
    if (ts.isExpressionStatement(statement) && statement.getText(parsed).startsWith('window.attachKbFileToDraft =')) {
      vm.runInContext(statement.getText(parsed), context);
    }
    if (ts.isFunctionDeclaration(statement) && statement.name && functions.includes(statement.name.text)) {
      vm.runInContext(statement.getText(parsed), context);
    }
  }
  // Install the production event wiring, not a hand-written listener surrogate.
  const listenerStart = source.lastIndexOf("if (typeof window !== 'undefined') {", source.indexOf("window.addEventListener('composer-members-change'"));
  const listenerEnd = source.indexOf('\nfunction _renderRecipientChip', listenerStart);
  vm.runInContext(source.slice(listenerStart, listenerEnd), context);
  vm.runInContext(fs.readFileSync(path.join(root, 'src/renderer/modules/composer-members.js'), 'utf8'), context);
  const read = () => vm.runInContext(`({recipient:getChatRecipient('new-chat'),exec:getExecOverride('new-chat'),
    attachments:_chatAttachList(DRAFT_CID),quotes:_getQuotes(DRAFT_CID),composer:window.composerMembers.draftSelectionSnapshot('new-chat')})`, context);
  return {
    context, input, apiFetch, invoke, read, listeners,
    switch: (agent: string | null, sid: string | null = null, identity?: any) => context.window.switchNewTaskDraftContext(agent, sid, identity),
    seed(text: string, label: string) {
      input.value = `@${label} ${text}`; input.setSelectionRange(1, input.value.length - 1, 'backward');
      context.window.composerMembers.restoreDraftSnapshot('new-chat', {
        members: context.getChatRecipient('new-chat').kind === 'agent' ? [context.getChatRecipient('new-chat')] : [],
        sourceConfigs: { internal: { provider: 'test', model: `${label}-source` } },
        mentions: [{ kind: 'agent', id: label, name: label, start: 0, end: text.length }],
      });
      context.setExecOverride('new-chat', { model: `${label}-model`, effort: 'high' });
      vm.runInContext(`_chatAttachSet(DRAFT_CID,[{name:${JSON.stringify(label + '.txt')},status:'ready'}]);
        _quotesByCid.set(DRAFT_CID,[{text:${JSON.stringify(label)}}]);`, context);
    },
    space: () => space,
  };
}

// Run the production chip and badge with production member normalization and
// event wiring. Only the host DOM is reduced; no recipient renderer is stubbed.
function productionChipHarness() {
  const h = harness(); const c = h.context;
  c.agents = []; c._agentsCache = [];
  const host = {
    title: '', badge: null as any,
    removeAttribute(name: string) { if (name === 'title') this.title = ''; },
    querySelector: () => host.badge,
    appendChild: (node: any) => { host.badge = node; },
  };
  const chip = { textContent: '', closest: () => host, removeAttribute: vi.fn(), setAttribute: vi.fn() };
  const getElement = c.document.getElementById;
  c.document.getElementById = (id: string) => ['new-chat-recipient-name', 'chat-recipient-name'].includes(id) ? chip : getElement(id);
  c.document.createElement = () => ({ textContent: '', remove: () => { host.badge = null; } });
  c.t = (key: string, params?: any) => params?.names || key;
  for (const name of ['_renderRecipientMoreBadge', '_renderRecipientChip']) {
    const statement = parsed.statements.find(node => ts.isFunctionDeclaration(node) && node.name?.text === name)!;
    vm.runInContext(statement.getText(parsed), c);
  }
  const atoms = () => ({ ...h.read(), text: h.input.value, space: h.space(),
    selection: [h.input.selectionStart, h.input.selectionEnd, h.input.selectionDirection] });
  return { ...h, host, chip, atoms, render: (target = 'new-chat') => c._renderRecipientChip(target) };
}

describe('populated new-task production recipient chip', () => {
  it('shows the persisted conversation owner even without selected collaborators', () => {
    const h = productionChipHarness();
    h.context.window.getPersonalBotConversationBinding = () => ({ agentId: 'owner', bot: { name: '日报负责人' } });
    h.render('conversation');
    expect(h.chip.textContent).toBe('日报负责人');
    expect(h.host.title).toBe('日报负责人');
    expect(h.host.badge).toBeNull();
  });

  it('keeps the bound owner as recipient while selecting and clearing collaborators', () => {
    const h = productionChipHarness();
    h.context.window.getPersonalBotConversationBinding = () => ({ agentId: 'owner', bot: { name: '日报负责人' } });
    const cm = h.context.window.composerMembers;
    cm.setMembers('conversation', [{ kind: 'agent', id: 'reviewer', name: '复算助手' }]);
    expect(h.context.getChatRecipient('conversation')).toMatchObject({ kind: 'agent', id: 'owner' });
    expect(h.chip.textContent).toBe('日报负责人');
    expect(h.host.badge.textContent).toBe('+1');
    expect(cm.getMembers('conversation')).toEqual([{ kind: 'agent', id: 'reviewer', name: '复算助手' }]);
    cm.clearMembers('conversation');
    expect(h.context.getChatRecipient('conversation')).toMatchObject({ kind: 'agent', id: 'owner' });
    expect(h.host.badge).toBeNull();
    h.context.window.getPersonalBotConversationBinding = () => null;
    cm.setMembers('conversation', [{ kind: 'agent', id: 'reviewer', name: '复算助手' }]);
    expect(h.context.getChatRecipient('conversation')).toMatchObject({ kind: 'agent', id: 'reviewer' });
  });

  it('does not retarget ordinary chats when the personal binding lookup returns empty', () => {
    const h = productionChipHarness();
    const statement = parsed.statements.find(node => node.getText(parsed).startsWith("window.addEventListener('personal-bot:conversation'"))!;
    h.context._refreshChatHeader = vi.fn();
    h.context.window.getPersonalBotConversationBinding = () => null;
    vm.runInContext(statement.getText(parsed), h.context);
    const recipient = h.context.getChatRecipient('conversation');
    const config = h.context.getExecOverride('conversation');
    h.context.window.dispatchEvent(new h.context.CustomEvent('personal-bot:conversation', { detail: { cid: 'old-conversation' } }));
    expect(h.context.getChatRecipient('conversation')).toEqual(recipient);
    expect(h.context.getExecOverride('conversation')).toEqual(config);
  });

  it('repairs the displayed saved id-only member on A/B/back while preserving every draft atom', () => {
    const h = productionChipHarness();
    h.switch('cold-a', 'space-a'); h.seed('private A draft', 'a');
    const saved = h.atoms();
    expect(saved.composer.members).toEqual([{ kind: 'agent', id: 'cold-a', name: 'cold-a' }]);
    h.switch('cold-b', 'space-a'); h.seed('private B draft', 'b');
    h.switch('cold-a', 'space-a', { agent_id: 'cold-a', name: '恢复名称', userId: 'user-1' });
    expect(h.chip.textContent).toBe('恢复名称'); expect(h.host.title).toBe('恢复名称');
    expect(h.atoms()).toEqual({ ...saved, recipient: { kind: 'agent', id: 'cold-a', name: '恢复名称' } });
    expect(h.context.agents).toEqual([]); expect(h.context._agentsCache).toEqual([]);
    expect(h.apiFetch).not.toHaveBeenCalled(); expect(h.invoke).not.toHaveBeenCalled();
  });

  it('refreshes a populated mounted chip without resetting content, membership, selection or config', () => {
    const h = productionChipHarness();
    h.switch('cold-a', 'space-a'); h.seed('keep mounted text', 'a');
    const snapshot = h.read().composer; snapshot.members[0].name = '旧成员名';
    h.context.window.composerMembers.restoreDraftSnapshot('new-chat', snapshot);
    const saved = h.atoms();
    const reset = vi.spyOn(h.context.window.composerMembers, 'resetTarget');
    const restore = vi.spyOn(h.context.window.composerMembers, 'restoreDraftSnapshot');
    h.switch('cold-a', 'space-a', { agent_id: 'cold-a', name: '当前名称', userId: 'user-1' });
    expect(h.chip.textContent).toBe('当前名称'); expect(h.host.title).toBe('当前名称');
    expect(h.atoms()).toEqual({ ...saved, recipient: { kind: 'agent', id: 'cold-a', name: '当前名称' } });
    expect(reset).not.toHaveBeenCalled(); expect(restore).not.toHaveBeenCalled();
  });

  it('resolves a populated chip from the current same-id registry ahead of both stale snapshots', () => {
    const h = productionChipHarness();
    h.switch('cold-a'); h.seed('keep renamed text', 'a');
    h.context.setChatRecipient('new-chat', { kind: 'agent', id: 'cold-a', name: '旧接收者名' });
    const saved = h.atoms();
    h.context._agentsCache = [{ agent_id: 'other-id', name: '错误名称' }, { agent_id: 'cold-a', name: '最新注册名' }];
    h.render();
    expect(h.chip.textContent).toBe('最新注册名'); expect(h.host.title).toBe('最新注册名');
    expect(h.atoms()).toEqual(saved);
  });

  it('resolves each member by identity without reordering, renaming contacts or borrowing another id name', () => {
    const h = productionChipHarness();
    h.switch('cold-a', null, { agent_id: 'cold-a', name: 'A 当前名', userId: 'user-1' });
    const members = [
      { kind: 'agent', id: 'cold-b', name: 'B 旧名' },
      { kind: 'agent', id: 'cold-a', name: 'cold-a' },
      { kind: 'contact', id: 'person', name: '联系人' },
    ];
    h.context.window.composerMembers.restoreDraftSnapshot('new-chat', { members, mentions: [], sourceConfigs: { internal: { model: 'chosen' } } });
    h.context.setChatRecipient('new-chat', { kind: 'agent', id: 'cold-a', name: 'A 当前名' });
    const saved = h.atoms();
    h.context._agentsCache = [{ agent_id: 'unrelated', name: '错误名称' }, { agent_id: 'person', name: '不是联系人' }];
    h.render();
    expect(h.chip.textContent).toBe('B 旧名'); expect(h.host.title).toBe('B 旧名、A 当前名、联系人');
    expect(h.host.badge.textContent).toBe('+2'); expect(h.atoms()).toEqual(saved);
    h.context._agentsCache.push({ agent_id: 'cold-b', name: 'B 最新名' }); h.render();
    expect(h.chip.textContent).toBe('B 最新名'); expect(h.host.title).toBe('B 最新名、A 当前名、联系人');
    expect(h.atoms()).toEqual(saved);
  });

  it('does not use a previous account recipient name for the same-id member', () => {
    const h = productionChipHarness();
    h.switch('cold-a'); h.seed('private A text', 'a');
    h.context.setChatRecipient('new-chat', { kind: 'agent', id: 'cold-a', name: 'Private previous account name' });
    h.context.currentUserId = 'user-2'; const saved = h.atoms(); h.render();
    expect(h.chip.textContent).toBe('cold-a'); expect(h.host.title).not.toContain('Private');
    expect(h.atoms()).toEqual(saved);
  });

  it('keeps ordinary-conversation member rendering unchanged when a registry is loaded', () => {
    const h = productionChipHarness();
    h.context.window.composerMembers.restoreDraftSnapshot('conversation', {
      members: [{ kind: 'agent', id: 'cold-a', name: 'Conversation snapshot' }],
    });
    h.context._agentsCache = [{ agent_id: 'cold-a', name: 'New-task-only rename' }];
    h.render('conversation');
    expect(h.chip.textContent).toBe('Conversation snapshot');
  });
});

describe('native new-task collaborator selection', () => {
  function nativeHarness() {
    const h = harness();
    // The directory's existing submission seam derives the native owner from
    // the mounted recipient. The Electron fixture below loads the real getter.
    h.context.window.getNewTaskAssistant = () => {
      const recipient = h.context.getChatRecipient('new-chat');
      return recipient.kind === 'agent' && ['bot-a', 'bot-b'].includes(recipient.id)
        ? { agent_id: recipient.id } : null;
    };
    return h;
  }

  it('keeps A as the native owner while collaborators and every draft atom round-trip', () => {
    const h = nativeHarness(); h.switch('bot-a', 'space-a'); h.seed('A task', 'a');
    const cm = h.context.window.composerMembers;
    cm.addMember('new-chat', { kind: 'agent', id: 'bot-b', name: 'B' });
    cm.addMember('new-chat', { kind: 'agent', id: 'bot-c', name: 'C' });
    expect(h.read().recipient).toMatchObject({ kind: 'agent', id: 'bot-a' });
    expect(h.context.window.getNewTaskAssistant()).toEqual({ agent_id: 'bot-a' });
    expect(h.read().exec).toEqual({ model: 'a-model', effort: 'high' });
    const saved = h.read(); const text = h.input.value;
    h.switch('bot-b', 'space-a'); h.seed('B task', 'b');
    h.switch('bot-a', 'space-a');
    expect(h.read()).toEqual(saved); expect(h.input.value).toBe(text); expect(h.space()).toBe('space-a');
    expect(h.apiFetch).not.toHaveBeenCalled(); expect(h.invoke).not.toHaveBeenCalled();
  });

  it('retains ordinary multi-member routing without promoting an owner', () => {
    const h = nativeHarness(); h.switch(null, 'space-a');
    const cm = h.context.window.composerMembers;
    cm.setMembers('new-chat', [{kind:'agent',id:'bot-a',name:'A'}, {kind:'agent',id:'bot-b',name:'B'}]);
    expect(h.read().recipient.kind).toBe('commander');
    expect(h.context.window.getNewTaskAssistant()).toBeNull();
  });

  it('keeps ordinary sequential A then B selection ordinary while retaining single-agent routing', () => {
    const h = nativeHarness(); h.switch(null, 'space-a');
    const cm = h.context.window.composerMembers;
    cm.addMember('new-chat', {kind:'agent',id:'bot-a',name:'A'});
    expect(h.read().recipient).toMatchObject({kind:'agent',id:'bot-a'});
    expect(h.context.window.getNewTaskAssistant()).toEqual({agent_id:'bot-a'});
    cm.addMember('new-chat', {kind:'agent',id:'bot-b',name:'B'});
    expect(h.read().recipient.kind).toBe('commander');
    expect(h.context.window.getNewTaskAssistant()).toBeNull();
    cm.removeMember('new-chat', 'bot-a');
    expect(h.read().recipient).toMatchObject({kind:'agent',id:'bot-b'});
    cm.addMember('new-chat', {kind:'agent',id:'bot-a',name:'A'});
    expect(h.read().recipient.kind).toBe('commander');
    expect(h.space()).toBe('space-a');
  });

  it('does not carry explicit preparation into another account with the same recipient id', () => {
    const h = nativeHarness(); h.switch('bot-a', 'space-a');
    h.context.currentUserId = 'user-2';
    h.context.window.composerMembers.setMembers('new-chat', [
      {kind:'agent',id:'bot-a',name:'A'}, {kind:'agent',id:'bot-b',name:'B'},
    ]);
    expect(h.read().recipient.kind).toBe('commander');
    expect(h.context.window.getNewTaskAssistant()).toBeNull();
  });

  it.each(['empty-entry', 'transfer', 'account'])('ends explicit preparation at %s before ordinary A then B selection', (transition) => {
    const h = nativeHarness(); h.switch('bot-a', 'space-a');
    const cm = h.context.window.composerMembers;
    // An intentional preserved entry still belongs to A, even when empty.
    h.context.onEnterNewChatView({preserveTaskContext:true});
    cm.setMembers('new-chat', [{kind:'agent',id:'bot-a',name:'A'}, {kind:'agent',id:'bot-b',name:'B'}]);
    expect(h.read().recipient).toMatchObject({kind:'agent',id:'bot-a'});
    cm.clearMembers('new-chat');
    if (transition === 'empty-entry') h.context.onEnterNewChatView();
    if (transition === 'transfer') {
      vm.runInContext(`_pendingNewChatRecipient = getChatRecipient('new-chat');`, h.context);
      h.context._transferNewChatRecipientTo('bound-a');
      cm.transferTarget('new-chat', 'bound-a');
      expect(vm.runInContext(`_recipientByCid['bound-a'].id`, h.context)).toBe('bot-a');
    }
    if (transition === 'account') {
      h.context.currentUserId = 'user-2'; h.switch(null, 'space-a');
      h.context.currentUserId = 'user-1'; h.switch(null, 'space-a');
    }
    cm.addMember('new-chat', {kind:'agent',id:'bot-a',name:'A'});
    expect(h.read().recipient).toMatchObject({kind:'agent',id:'bot-a'});
    cm.addMember('new-chat', {kind:'agent',id:'bot-b',name:'B'});
    expect(h.read().recipient.kind).toBe('commander');
    expect(h.context.window.getNewTaskAssistant()).toBeNull();
  });

  it('keeps the prepared owner for a sole collaborator and switches only through an explicit draft context', () => {
    const h = nativeHarness(); h.switch('bot-a', 'space-a'); h.seed('A task', 'a');
    h.context.conversations = [{ conversation_id:'old-conversation', personal_bot_agent_id:'bot-a' }];
    const cm = h.context.window.composerMembers;
    cm.setMembers('new-chat', [{kind:'agent',id:'bot-b',name:'B'}]);
    expect(h.read().recipient).toMatchObject({kind:'agent',id:'bot-a'});
    expect(h.read().exec).toEqual({model:'a-model',effort:'high'});
    cm.addMember('new-chat', {kind:'agent',id:'bot-c',name:'C'});
    expect(h.read().recipient).toMatchObject({kind:'agent',id:'bot-a'});
    cm.setMembers('conversation', [{kind:'agent',id:'bot-b',name:'B'}]);
    expect(h.context.conversations[0].personal_bot_agent_id).toBe('bot-a');
  });
});

describe('new task draft context swapping', () => {

  it('round-trips cold identities with separate same-name drafts and all draft atoms intact', () => {
    const h = harness();
    h.context.agents = []; h.context._agentsCache = [];
    const a = { agent_id: 'cold-a', name: '新助手', userId: 'user-1' };
    const b = { agent_id: 'cold-b', name: '新助手', userId: 'user-1' };
    h.switch(a.agent_id, 'space-a', a);
    expect(h.read().recipient).toEqual({ kind: 'agent', id: 'cold-a', name: '新助手' });
    h.seed('A private draft', 'a'); const saved = h.read();
    const selection = [h.input.selectionStart, h.input.selectionEnd, h.input.selectionDirection];
    h.switch(b.agent_id, 'space-a', b);
    expect(h.input.value).toBe(''); expect(h.read().recipient.id).toBe('cold-b');
    h.seed('B private draft', 'b');
    h.switch(a.agent_id, 'space-a', a);
    expect(h.read()).toEqual(saved); expect(h.input.value).toBe('@a A private draft');
    expect([h.input.selectionStart, h.input.selectionEnd, h.input.selectionDirection]).toEqual(selection);
    expect(h.space()).toBe('space-a');
    expect(h.context.agents).toEqual([]); expect(h.context._agentsCache).toEqual([]);
    expect(h.apiFetch).not.toHaveBeenCalled(); expect(h.invoke).not.toHaveBeenCalled();
  });

  it.each(['', 'cold-a'])('repairs a saved %s name without restoring a different target or losing configuration', (name) => {
    const h = harness(); h.context.agents = []; h.context._agentsCache = [];
    h.switch('cold-a'); h.seed('saved text', 'a');
    h.context.setChatRecipient('new-chat', { kind: 'agent', id: 'cold-a', name });
    const saved = h.read(); h.switch('cold-b');
    h.switch('cold-a', null, { agent_id: 'cold-a', name: '恢复名称', userId: 'user-1' });
    expect(h.read()).toEqual({ ...saved, recipient: { kind: 'agent', id: 'cold-a', name: '恢复名称' } });
    expect(h.input.value).toBe('@a saved text');
  });

  it('keeps the requested stable target when an old saved recipient disagrees with its draft context', () => {
    const h = harness(); h.context.agents = [];
    h.switch('cold-a'); h.seed('A draft', 'a'); h.switch('cold-b');
    vm.runInContext(`_newTaskDraftContexts.get(JSON.stringify(['user-1','agent','cold-a',''])).recipient =
      {kind:'agent', id:'cold-b', name:'B'};`, h.context);
    h.switch('cold-a', null, { agent_id: 'cold-a', name: 'A', userId: 'user-1' });
    expect(h.read().recipient).toEqual({ kind: 'agent', id: 'cold-a', name: 'A' });
    expect(h.input.value).toBe('@a A draft'); expect(h.read().exec).toEqual({ model: 'a-model', effort: 'high' });
    expect(h.read().attachments).toMatchObject([{ name: 'a.txt' }]);
  });

  it('refreshes the mounted cold identity without resetting content, selection, membership or execution configuration', () => {
    const h = harness(); h.context.agents = [];
    h.switch('cold-a', 'space-a'); h.seed('keep text', 'a');
    const saved = h.read(); const selection = [h.input.selectionStart, h.input.selectionEnd, h.input.selectionDirection];
    const reset = vi.spyOn(h.context.window.composerMembers, 'resetTarget');
    const restore = vi.spyOn(h.context.window.composerMembers, 'restoreDraftSnapshot');
    h.switch('cold-a', 'space-a', { agent_id: 'cold-a', name: '当前名称', userId: 'user-1' });
    expect(h.read()).toEqual({ ...saved, recipient: { kind: 'agent', id: 'cold-a', name: '当前名称' } });
    expect(h.input.value).toBe('@a keep text');
    expect([h.input.selectionStart, h.input.selectionEnd, h.input.selectionDirection]).toEqual(selection);
    expect(reset).not.toHaveBeenCalled(); expect(restore).not.toHaveBeenCalled();
  });

  it.each([
    { agent_id: 'another-id', name: 'Wrong target', userId: 'user-1' },
    { agent_id: 'cold-a', name: 'Old account private name', userId: 'other-user' },
  ])('ignores a mismatched known identity $name on a mounted draft', (identity) => {
    const h = harness(); h.context.agents = [];
    h.switch('cold-a'); h.seed('keep text', 'a'); const saved = h.read();
    h.switch('cold-a', null, identity);
    expect(h.read()).toEqual(saved); expect(h.input.value).toBe('@a keep text');
    h.switch('cold-b'); h.switch('cold-a', null, identity);
    expect(h.read()).toEqual(saved);
  });

  it('uses the loaded registry rename ahead of a cold identity snapshot in the production chip', () => {
    const h = harness(); h.context.agents = []; h.context._agentsCache = [];
    h.switch('cold-a', null, { agent_id: 'cold-a', name: '创建时名称', userId: 'user-1' });
    expect(h.read().recipient.name).toBe('创建时名称');
    const chip = { textContent: '', closest: () => null, removeAttribute: vi.fn() };
    const getElement = h.context.document.getElementById;
    h.context.document.getElementById = (id: string) => id === 'new-chat-recipient-name' ? chip : getElement(id);
    h.context._renderRecipientMoreBadge = vi.fn();
    const render = parsed.statements.find(statement => ts.isFunctionDeclaration(statement) && statement.name?.text === '_renderRecipientChip')!;
    vm.runInContext(render.getText(parsed), h.context);
    h.context._renderRecipientChip('new-chat'); expect(chip.textContent).toBe('创建时名称');
    h.context._agentsCache = [{ agent_id: 'cold-a', name: '最新名称' }];
    h.context._renderRecipientChip('new-chat'); expect(chip.textContent).toBe('最新名称');
    expect(h.read().recipient.id).toBe('cold-a');
  });

  it('discards an old-account identity and private draft on the same stable target id', () => {
    const h = harness(); h.context.agents = [];
    const old = { agent_id: 'cold-a', name: 'Private first account name', userId: 'user-1' };
    h.switch('cold-a', null, old); h.seed('private', 'private');
    h.context.currentUserId = 'user-2'; h.switch('cold-a', null, old);
    expect(h.read().recipient).toEqual({ kind: 'agent', id: 'cold-a', name: 'cold-a' });
    expect(h.input.value).toBe(''); expect(h.read().attachments).toEqual([]); expect(h.read().exec).toBeNull();
    h.switch('cold-a', null, { ...old, name: 'Second account name', userId: 'user-2' });
    expect(h.read().recipient.name).toBe('Second account name');
  });

  it('round-trips all draft atoms between assistant, space and default contexts', () => {
    const h = harness();
    h.seed('commander text', 'default'); const commander = h.read();
    expect(commander.composer.mentions).toHaveLength(1);
    h.switch('bot-a', 'space-a');
    expect(h.input.value).toBe(''); expect(h.read().recipient).toMatchObject({ kind: 'agent', id: 'bot-a' });
    expect(h.read().exec).toBeNull(); expect(h.read().attachments).toEqual([]); expect(h.read().quotes).toEqual([]);
    expect(h.read().composer.members).toEqual([]); expect(h.space()).toBe('space-a');
    h.seed('assistant text', 'assistant'); const assistant = h.read();
    h.switch('bot-a', 'space-b'); expect(h.input.value).toBe('');
    h.seed('another space', 'space-b');
    h.switch(null); expect(h.input.value).toBe('@default commander text'); expect(h.read()).toEqual(commander);
    expect([h.input.selectionStart, h.input.selectionEnd, h.input.selectionDirection]).toEqual([1, '@default commander text'.length - 1, 'backward']);
    h.switch('bot-a', 'space-a'); expect(h.input.value).toBe('@assistant assistant text'); expect(h.read()).toEqual(assistant);
    expect(h.context.syncChatRichComposerFromTextarea).toHaveBeenCalled();
    expect(h.apiFetch).not.toHaveBeenCalled(); expect(h.invoke).not.toHaveBeenCalled();
  });

  it('restores a personal @ draft atomically with production member and recipient listeners installed', () => {
    const h = harness();
    const notifications: any[] = [];
    h.context.window.addEventListener('cogseed:recipient-changed', () => notifications.push(h.read()));
    h.switch('bot-a', 'space-a');
    h.input.value = '@Policy review this';
    h.context.window.composerMembers.setMentionSidecar('new-chat', [{ id: 'policy', name: 'Policy', start: 0 }]);
    h.context.setExecOverride('new-chat', { model: 'chosen-model', effort: 'low' });
    const saved = h.read();
    expect(saved.recipient).toMatchObject({ kind:'agent',id:'bot-a' });
    expect(saved.composer.members).toEqual([]);
    expect(saved.composer.mentions).toHaveLength(1);
    h.switch('bot-b');
    notifications.length = 0;
    h.switch('bot-a', 'space-a');
    expect(h.read()).toEqual(saved);
    expect(notifications).toEqual([saved]);
    // The protection ends with the swap: a real single-member edit still retargets.
    h.context.window.composerMembers.setMembers('new-chat', [{kind:'agent',id:'policy',name:'Policy'}]);
    expect(h.read().recipient).toMatchObject({kind:'agent',id:'policy'});
    expect(h.read().exec).toBeNull();
  });

  it('binds attachment ownership on first resolved uid before any context swap', async () => {
    const h = harness(''); h.context.currentUserId = 'resolved-user';
    h.invoke.mockResolvedValueOnce({ok:true,items:[{info:{name:'first.txt',kind:'text'}}]});
    await h.context._chatAttachPickAndUpload('main_chat');
    expect(h.read().attachments).toMatchObject([{name:'first.txt'}]);
    h.apiFetch.mockResolvedValueOnce({json:async()=>({ok:true,items:[{name:'first.txt',kind:'text',bytes:8}]})});
    await h.context._chatAttachRefreshFromServer('main_chat');
    expect(h.read().attachments).toMatchObject([{name:'first.txt',bytes:8}]);
    h.context.currentUserId = 'other-user';
    h.invoke.mockResolvedValueOnce({ok:true,items:[{info:{name:'other.txt',kind:'text'}}]});
    await h.context._chatAttachPickAndUpload('main_chat');
    expect(h.read().attachments.map((item:any)=>item.name)).toEqual(['first.txt']);
    h.switch(null); expect(h.read().attachments).toEqual([]);
  });

  it('restores an exact execution override when only the space changes', () => {
    const h = harness(); h.switch('bot-a', 'space-a');
    h.context.setExecOverride('new-chat', { effort: 'low' });
    h.switch('bot-a', 'space-b');
    h.context.setExecOverride('new-chat', { provider: 'other', model: 'other-model', effort: 'high' });
    h.switch('bot-a', 'space-a');
    expect(h.read().exec).toEqual({ effort: 'low' });
  });

  it('keeps an ordinary-agent source draft and makes a repeated context a strict no-op', () => {
    const h = harness();
    h.context.setChatRecipient('new-chat', { kind: 'agent', id: 'ordinary', name: 'Ordinary' });
    h.seed('ordinary text', 'ordinary'); const saved = h.read();
    h.switch('bot-a'); h.seed('personal text', 'personal');
    const reset = vi.spyOn(h.context.window.composerMembers, 'resetTarget');
    const restore = vi.spyOn(h.context.window.composerMembers, 'restoreDraftSnapshot');
    h.switch('bot-a');
    expect(h.input.value).toBe('@personal personal text'); expect(reset).not.toHaveBeenCalled(); expect(restore).not.toHaveBeenCalled();
    h.switch('ordinary'); expect(h.input.value).toBe('@ordinary ordinary text'); expect(h.read()).toEqual(saved);
    expect(vm.runInContext(`[_recipientByCid['old-conversation'],_execOverrideByCid['old-conversation'],
      _chatAttachList('old-conversation'),_getQuotes('old-conversation')]`, h.context)).toEqual([
      { kind: 'agent', id: 'old-agent' }, { model: 'old-model' }, [{ name: 'old.txt' }], [{ text: 'old quote' }],
    ]);
  });

  it('binds the first resolved boot uid without discarding an already typed ordinary-agent draft', () => {
    const h = harness('');
    h.context.currentUserId = 'resolved-user';
    h.context.setChatRecipient('new-chat', { kind: 'agent', id: 'ordinary', name: 'Ordinary' });
    h.seed('ordinary text', 'ordinary'); const saved = h.read();
    h.switch('bot-a'); expect(h.input.value).toBe('');
    h.switch('ordinary'); expect(h.input.value).toBe('@ordinary ordinary text'); expect(h.read()).toEqual(saved);
    h.context.currentUserId = 'other-user'; h.switch('ordinary');
    expect(h.input.value).toBe(''); expect(h.read().composer.members).toEqual([]);
  });

  it('clears account-owned snapshots instead of restoring or saving the previous account UI', () => {
    const h = harness(); h.seed('private commander', 'private'); h.switch('bot-a'); h.seed('private bot', 'private-bot');
    h.context.currentUserId = 'user-2'; h.switch('bot-a');
    expect(h.input.value).toBe(''); expect(h.read().attachments).toEqual([]); expect(h.read().composer.members).toEqual([]);
    h.seed('second user', 'second'); h.switch(null); expect(h.input.value).toBe('');
    h.context.currentUserId = 'user-1'; h.switch('bot-a'); expect(h.input.value).toBe('');
  });

  it('routes late placeholder upload results back to their source draft', async () => {
    const h = harness(); h.switch('bot-a');
    const response = deferred<any>(); h.apiFetch.mockImplementationOnce(() => response.promise);
    const upload = h.context._chatAttachImportPaths('main_chat', [{ path: '/fixture/a.txt', name: 'a.txt' }]);
    expect(h.read().attachments[0].status).toBe('uploading');
    h.switch('bot-b'); h.seed('B draft', 'b');
    response.resolve({ json: async () => ({ ok: true, info: { name: 'stored-a.txt', kind: 'text', bytes: 4 } }) });
    await upload;
    expect(h.read().attachments.map((x: any) => x.name)).toEqual(['b.txt']);
    h.switch('bot-a'); expect(h.read().attachments).toMatchObject([{ name: 'stored-a.txt', status: 'ready' }]);
  });

  it('routes uploads that finish hashing after a switch and late native picker results', async () => {
    const h = harness(); h.switch('bot-a');
    const bytes = deferred<ArrayBuffer>();
    const upload = h.context._chatAttachUpload('main_chat', [{ name: 'a.txt', size: 1, arrayBuffer: () => bytes.promise }]);
    const picked = deferred<any>(); h.invoke.mockImplementationOnce(() => picked.promise);
    const picker = h.context._chatAttachPickAndUpload('main_chat');
    h.switch('bot-b');
    bytes.resolve(new ArrayBuffer(1));
    h.apiFetch.mockResolvedValue({ json: async () => ({ ok: true, info: { name: 'uploaded.txt', kind: 'text' } }) });
    picked.resolve({ ok: true, items: [{ info: { name: 'picked.txt', kind: 'text' } }] });
    await Promise.all([upload, picker]);
    expect(h.read().attachments).toEqual([]);
    h.switch('bot-a'); expect(h.read().attachments.map((x: any) => x.name).sort()).toEqual(['picked.txt', 'uploaded.txt']);
  });

  it('keeps late KB imports on their initiating draft without hijacking navigation', async () => {
    const h = harness(); h.switch('bot-a');
    const imported = deferred<any>(); h.invoke.mockImplementationOnce(() => imported.promise);
    const afterNavigate = vi.fn();
    const pending = h.context.window.attachKbFileToDraft('kb.fixture', {}, 'main_chat', afterNavigate);
    h.switch('bot-b');
    imported.resolve({ ok: true, info: { name: 'kb.txt', kind: 'text' } });
    await pending;
    expect(afterNavigate).not.toHaveBeenCalled(); expect(h.read().attachments).toEqual([]);
    h.switch('bot-a'); expect(h.read().attachments).toMatchObject([{ name: 'kb.txt' }]);
  });

  it('keeps dropped-file completion and awaited removal on their original contexts', async () => {
    const h = harness(); h.switch('bot-a');
    const dropped = deferred<any>();
    h.context.window.cogseed.importDroppedAttachments.mockImplementationOnce(() => dropped.promise);
    const pending = h.context._chatAttachImportDropped('main_chat', [{ name: 'folder' }]);
    h.switch('bot-b'); h.seed('keep b', 'b');
    dropped.resolve({ ok: true, items: [{ displayName: 'folder', info: { name: 'folder:fixture:folder', kind: 'folder' } }] });
    await pending; expect(h.read().attachments.map((x: any) => x.name)).toEqual(['b.txt']);
    h.switch('bot-a'); expect(h.read().attachments[0].kind).toBe('folder');
    const removed = deferred<void>(); h.context._chatAttachDeleteItemFile.mockImplementationOnce(() => removed.promise);
    const removal = h.context._chatAttachRemove('main_chat', 0);
    h.switch('bot-b'); removed.resolve(); await removal;
    expect(h.read().attachments.map((x: any) => x.name)).toEqual(['b.txt']);
    h.switch('bot-a'); expect(h.read().attachments).toEqual([]);
  });

  it('refreshes only known source-context names, retaining uploads and newer context files', async () => {
    const h = harness(); h.switch('bot-a'); h.seed('a text', 'a');
    vm.runInContext(`_chatAttachSet(DRAFT_CID, [..._chatAttachList(DRAFT_CID), {tempId:'pending',name:'pending.txt',status:'uploading'}]);`, h.context);
    const response = deferred<any>(); h.apiFetch.mockImplementationOnce(() => response.promise);
    const refresh = h.context._chatAttachRefreshFromServer('main_chat');
    h.switch('bot-b'); h.seed('b text', 'b');
    response.resolve({ json: async () => ({ ok: true, items: [
      {name:'a.txt',kind:'text',bytes:12}, {name:'b.txt',kind:'text'}, {name:'pending.txt',kind:'text'},
    ] }) });
    await refresh;
    expect(h.read().attachments.map((x: any) => x.name)).toEqual(['b.txt']);
    h.switch('bot-a');
    expect(h.read().attachments).toMatchObject([
      {name:'a.txt',bytes:12,status:'ready'}, {tempId:'pending',name:'pending.txt',status:'uploading'},
    ]);
  });

  it('ignores stale shared-pool refreshes and late results after account switches', async () => {
    const h = harness();
    const response = deferred<any>(); h.apiFetch.mockImplementationOnce(() => response.promise);
    const refresh = h.context._chatAttachRefreshFromServer('main_chat');
    h.switch('bot-a');
    response.resolve({ json: async () => ({ ok: true, items: [{ name: 'foreign.txt', kind: 'text' }] }) });
    await refresh; expect(h.read().attachments).toEqual([]);
    const picked = deferred<any>(); h.invoke.mockImplementationOnce(() => picked.promise);
    const picker = h.context._chatAttachPickAndUpload('main_chat');
    h.context.currentUserId = 'user-2'; h.switch('bot-a');
    picked.resolve({ ok: true, items: [{ info: { name: 'private.txt', kind: 'text' } }] });
    await picker; expect(h.read().attachments).toEqual([]);
    const count = h.apiFetch.mock.calls.length;
    await h.context._chatAttachRefreshFromServer('main_chat');
    expect(h.apiFetch).toHaveBeenCalledTimes(count + 1);
    await h.context._chatAttachRefreshFromServer('old-conversation');
    expect(h.apiFetch).toHaveBeenCalledTimes(count + 2);
  });
});


// Use the production Agent entry and the real draft swap, with only IPC and
// directory I/O deferred. No model, conversation creation or native CLI runs.
function agentUseHarness({ realInitialMessage = false } = {}) {
  const h = harness();
  const c = h.context;
  c.currentView = 'agents';
  c.createLogger = () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn() });
  const timers: Array<() => void> = [];
  c.setTimeout = vi.fn((callback: () => void) => { timers.push(callback); return timers.length; });
  Object.assign(h.input, { dispatchEvent: vi.fn(), focus: vi.fn() });
  c.Event = class { constructor(public type: string, public options: any) {} };
  c.handleNewChatSubmit = vi.fn();
  const view = (name: string, options: any = { preserveTaskContext: true }) => {
    c.currentView = name;
    c.window.dispatchEvent(new c.CustomEvent('cogseed:view-changed', { detail: { view: name, ...options } }));
  };
  c.setView = vi.fn((name: string, _cid?: string, options?: any) => view(name, options));
  const botSource = fs.readFileSync(path.join(root, 'src/renderer/modules/personal-bot.js'), 'utf8');
  const eligibility = ts.createSourceFile('personal-bot.js', botSource, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS)
    .statements.find(statement => ts.isFunctionDeclaration(statement) && statement.name?.text === 'personalBotEligible');
  vm.runInContext(eligibility!.getText(), c);
  c.uiAlert = vi.fn();
  c.setChatUseSelection = vi.fn();
  c.window.loadPersonalBotDirectory = vi.fn(async () => undefined);
  c.window.prepareTaskConversation = vi.fn((agent: string, space: string | null) => {
    h.switch(agent === 'commander' ? null : agent, space); c.setView('new-chat', null, { preserveTaskContext: true });
    return true;
  });
  h.apiFetch.mockImplementation(async (url: string) => ({ json: async () => ({ ok: true,
    agent: { agent_id: url.split('/').pop(), name: url.split('/').pop(), source: 'custom', enabled: true } }) }));
  vm.runInContext(fs.readFileSync(path.join(root, 'src/renderer/modules/agents.js'), 'utf8'), c);
  if (!realInitialMessage) c._sendNewChatInitialMessage = vi.fn();
  return { ...h, timers, view };
}

describe('Agent Use async ownership', () => {
  it.each(['fetch', 'shelf', 'directory'])('keeps the latest same-account Use draft when the older %s result arrives', async (stage) => {
    const h = agentUseHarness(); const c = h.context;
    const late = deferred<any>(); const entered = deferred<void>();
    const suspend = () => { entered.resolve(); return late.promise; };
    if (stage === 'fetch') h.apiFetch.mockImplementationOnce(suspend);
    if (stage === 'shelf') h.invoke.mockImplementationOnce(suspend);
    if (stage === 'directory') c.window.loadPersonalBotDirectory.mockImplementationOnce(suspend);
    const a = c.useAgent('bot-a');
    await entered.promise;
    await c.useAgent('bot-b');
    expect(h.read().recipient.id).toBe('bot-b');
    h.seed('keep B', 'b'); const before = h.read();
    late.resolve(stage === 'fetch' ? { json: async () => ({ ok: true, agent: { agent_id: 'bot-a' } }) } : { ok: true });
    await a;
    expect(h.read()).toEqual(before); expect(h.input.value).toBe('@b keep B');
    expect(h.space()).toBe('');
    expect(c.window.prepareTaskConversation).toHaveBeenCalledTimes(1);
    expect(c._sendNewChatInitialMessage).toHaveBeenCalledTimes(1);
  });

  it.each(['success', 'failure'])('keeps B draft and portrait after a late A production-directory %s', async (outcome) => {
    const h = agentUseHarness(); const c = h.context;
    c.document.addEventListener = vi.fn();
    vm.runInContext(fs.readFileSync(path.join(root, 'src/renderer/modules/personal-bot-directory.js'), 'utf8'), c);
    const bots = [
      { agent_id: 'bot-a', name: 'A', icon: 'a-portrait' },
      { agent_id: 'bot-b', name: 'B', icon: 'b-portrait' },
    ];
    const late = deferred<any>(); const entered = deferred<void>(); let lists = 0;
    h.invoke.mockImplementation(async (channel: string) => {
      if (channel === 'personal_bot.list_bots') {
        if (++lists === 1) { entered.resolve(); return late.promise; }
        return { ok: true, bots };
      }
      if (channel === 'personal_bot.list_sessions') return { ok: true, groups: [] };
      return { ok: true };
    });
    h.switch('source', 'space-b'); h.seed('source text', 'source');
    const a = c.useAgent('bot-a'); await entered.promise;
    await c.useAgent('bot-b'); h.seed('B draft', 'b');
    const before = h.read(); const shell = c.window.getPersonalBotShellContext();
    expect(shell.selected).toMatchObject({ agent_id: 'bot-b', icon: 'b-portrait' });
    late.resolve(outcome === 'success' ? { ok: true, bots } : { ok: false }); await a;
    expect(h.read()).toEqual(before); expect(h.input.value).toBe('@b B draft');
    expect(h.space()).toBe('space-b'); expect(c.window.getPersonalBotShellContext()).toEqual(shell);
    expect(c._sendNewChatInitialMessage).toHaveBeenCalledTimes(1);
  });

  it('restores saved assistant drafts through Use without retargeting the source text', async () => {
    const h = agentUseHarness(); h.switch('bot-a', 'space-a'); h.seed('A text', 'a');
    await h.context.useAgent('bot-b');
    expect(h.input.value).toBe(''); expect(h.space()).toBe('space-a');
    h.seed('B text', 'b'); await h.context.useAgent('bot-a');
    expect(h.input.value).toBe('@a A text'); expect(h.space()).toBe('space-a');
  });

  it('keeps explicit example messages on the existing send entry after preparing the chosen draft', async () => {
    const h = agentUseHarness(); await h.context.useAgent('bot-a', 'Explicit example');
    expect(h.read().recipient.id).toBe('bot-a');
    expect(h.context._sendNewChatInitialMessage).toHaveBeenCalledWith('Explicit example', expect.any(Function));
  });

  it.each(['cli', 'p3394-gateway'])('preserves the existing %s Use route without adding a native shelf entry', async (kind) => {
    const h = agentUseHarness();
    h.apiFetch.mockResolvedValueOnce({ json: async () => ({ ok: true,
      agent: { agent_id: 'external', source: 'custom', runtime: { kind } } }) });
    await h.context.useAgent('external');
    expect(h.read().recipient).toMatchObject({ kind: 'agent', id: 'external' });
    expect(h.context.window.prepareTaskConversation).not.toHaveBeenCalled();
    expect(h.invoke).not.toHaveBeenCalled();
  });

  it('lets a newer Commander Use supersede a pending native Use without a shelf entry', async () => {
    const h = agentUseHarness(); const late = deferred<any>(); h.apiFetch.mockImplementationOnce(() => late.promise);
    const pending = h.context.useAgent('bot-a'); await h.context.useAgent('commander');
    late.resolve({ json: async () => ({ ok: true, agent: { agent_id: 'bot-a', source: 'custom' } }) }); await pending;
    expect(h.read().recipient.kind).toBe('commander'); expect(h.invoke).not.toHaveBeenCalled();
    expect(h.context.window.prepareTaskConversation).toHaveBeenCalledExactlyOnceWith('commander',null);
  });

  it.each(['account', 'view', 'space', 'recipient'])('ignores a late Use failure after a %s change', async (change) => {
    const h = agentUseHarness(); const late = deferred<any>();
    h.apiFetch.mockImplementationOnce(() => late.promise);
    const pending = h.context.useAgent('bot-a');
    if (change === 'account') h.context.currentUserId = 'other-user';
    if (change === 'view') h.context.currentView = 'conversation';
    if (change === 'space') h.context.window.setNewChatSpaceId('another-space');
    if (change === 'recipient') h.switch('bot-b');
    late.resolve({ json: async () => ({ ok: false, error: 'stale failure' }) }); await pending;
    expect(h.context.uiAlert).not.toHaveBeenCalled();
    expect(h.context.setView).not.toHaveBeenCalled();
  });
});


describe('native Use preparation failure', () => {
  it.each(['list-error', 'list-rejection', 'missing-target'])('preserves the source draft and supports retry after %s', async (failure) => {
    const h = agentUseHarness(); const c = h.context;
    c.document.addEventListener = vi.fn();
    vm.runInContext(fs.readFileSync(path.join(root, 'src/renderer/modules/personal-bot-directory.js'), 'utf8'), c);
    h.switch('source', 'source-space'); h.seed('private source text', 'source');
    c.currentView = 'new-chat'; c.currentCid = null;
    const before = h.read(); const beforeText = h.input.value;
    let failList = true;
    h.invoke.mockImplementation(async (channel: string) => {
      if (channel === 'personal_bot.list_bots') {
        if (failList) {
          if (failure === 'list-rejection') throw new Error('synthetic directory failure');
          return failure === 'list-error' ? { ok: false } : { ok: true, bots: [] };
        }
        return { ok: true, bots: [{ agent_id: 'bot-a', name: 'A', source: 'custom', icon: 'a-portrait' }] };
      }
      if (channel === 'personal_bot.list_sessions') return { ok: true, groups: [] };
      return { ok: true };
    });
    c.setView.mockClear();
    await c.useAgent('bot-a', 'Explicit example');
    expect(h.read()).toEqual(before);
    expect(h.input.value).toBe(beforeText); expect(h.space()).toBe('source-space');
    expect(c.setView).not.toHaveBeenCalled();
    expect(c.uiAlert).toHaveBeenCalledOnce();
    expect(c.uiAlert).toHaveBeenCalledWith('agents.launch_failed');
    expect(c._sendNewChatInitialMessage).not.toHaveBeenCalled();
    expect(h.invoke.mock.calls.filter(([channel]) => channel === 'personal_bot.add_to_shelf')).toHaveLength(1);

    failList = false;
    await c.useAgent('bot-a', 'Explicit example');
    expect(c.uiAlert).toHaveBeenCalledOnce();
    expect(h.read().recipient.id).toBe('bot-a'); expect(h.input.value).toBe('');
    expect(h.read().attachments).toEqual([]); expect(h.space()).toBe('source-space');
    expect(c._sendNewChatInitialMessage).toHaveBeenCalledExactlyOnceWith('Explicit example', expect.any(Function));
    h.switch('source', 'source-space');
    expect(h.read()).toEqual(before); expect(h.input.value).toBe(beforeText);
    expect(h.invoke.mock.calls.some(([channel]) => /create|personal_bot\.open|send/.test(channel))).toBe(false);
  });
});


describe('Use directory intent', () => {
  it.each(['Use', 'ordinary-refresh'])('keeps the %s directory contract after switching to automation', async (entry) => {
    const h = agentUseHarness(); const c = h.context;
    c.document.addEventListener = vi.fn();
    vm.runInContext(fs.readFileSync(path.join(root, 'src/renderer/modules/personal-bot-directory.js'), 'utf8'), c);
    const late = deferred<any>(); const entered = deferred<void>();
    h.invoke.mockImplementation(async (channel: string) => {
      if (channel === 'personal_bot.list_bots') { entered.resolve(); return late.promise; }
      if (channel === 'personal_bot.list_sessions') return { ok: true, groups: [] };
      return { ok: true };
    });
    const pending = entry === 'Use' ? c.useAgent('bot-a')
      : c.window.loadPersonalBotDirectory('bot-a', { retargetDraft: false });
    await entered.promise;
    h.view('auto');
    const before = c.window.getPersonalBotShellContext(); const draft = h.read();
    late.resolve({ ok: true, bots: [{ agent_id: 'bot-a', name: 'A', source: 'custom' }] }); await pending;
    if (entry === 'Use') {
      expect(c.window.getPersonalBotShellContext()).toEqual(before);
      expect(h.invoke.mock.calls.filter(([channel]) => channel === 'personal_bot.list_sessions')).toHaveLength(0);
    } else {
      expect(c.window.getPersonalBotShellContext().selected.agent_id).toBe('bot-a');
      expect(h.invoke.mock.calls.filter(([channel]) => channel === 'personal_bot.list_sessions')).toHaveLength(1);
    }
    expect(h.read()).toEqual(draft); expect(c.setView).not.toHaveBeenCalled();
  });
});

describe('Use early navigation ownership', () => {
  it.each(['fetch', 'shelf'])('withdraws Use irreversibly after a view round-trip during %s with the directory already loaded', async (stage) => {
    const h = agentUseHarness({ realInitialMessage: true }); const c = h.context;
    c.document.addEventListener = vi.fn();
    vm.runInContext(fs.readFileSync(path.join(root, 'src/renderer/modules/personal-bot-directory.js'), 'utf8'), c);
    const bots = [{ agent_id: 'source', name: 'Source', source: 'custom' },
      { agent_id: 'bot-a', name: 'A', source: 'custom' }];
    h.invoke.mockImplementation(async (channel: string) => channel === 'personal_bot.list_bots'
      ? { ok: true, bots } : channel === 'personal_bot.list_sessions' ? { ok: true, groups: [] } : { ok: true });
    h.switch('source', 'source-space'); h.seed('private source draft', 'source');
    await c.window.loadPersonalBotDirectory('source', { retargetDraft: false });
    expect(c.window.getPersonalBotShellContext()).toMatchObject({ state: 'ready', selected: { agent_id: 'source' } });
    vi.spyOn(c.window, 'prepareTaskConversation'); // Observe the production draft/navigation entry without replacing it.
    const before = h.read(); const beforeText = h.input.value;
    const late = deferred<any>(); const entered = deferred<void>();
    const suspend = () => { entered.resolve(); return late.promise; };
    if (stage === 'fetch') h.apiFetch.mockImplementationOnce(suspend);
    else h.invoke.mockImplementationOnce(suspend);
    const pending = c.useAgent('bot-a', 'Old example');
    await entered.promise;
    h.view('auto'); h.view('agents');
    expect(c.currentUserId).toBe('user-1'); expect(c.currentCid).toBe('old-conversation');
    expect(h.space()).toBe('source-space'); expect(h.read()).toEqual(before);
    late.resolve(stage === 'fetch' ? { json: async () => ({ ok: true, agent: bots[1] }) } : { ok: true });
    await pending;
    for (const callback of h.timers.splice(0)) callback();
    expect(h.read()).toEqual(before); expect(h.input.value).toBe(beforeText); expect(h.space()).toBe('source-space');
    expect(c.window.prepareTaskConversation).not.toHaveBeenCalled();
    expect(c.setView).not.toHaveBeenCalled(); expect(c.handleNewChatSubmit).not.toHaveBeenCalled();
    expect(c.uiAlert).not.toHaveBeenCalled();
  });
});

describe('Use delayed example ownership', () => {
  it.each(['commander', 'bot-b', 'account', 'view', 'conversation', 'space', 'recipient'])('drops A example after a newer %s context', async (change) => {
    const h = agentUseHarness({ realInitialMessage: true }); const c = h.context;
    await c.useAgent('bot-a', 'Example for A');
    if (change === 'commander' || change === 'bot-b') await c.useAgent(change);
    if (change === 'account') c.currentUserId = 'other-user';
    if (change === 'view') c.currentView = 'auto';
    if (change === 'conversation') c.currentCid = 'other-conversation';
    if (change === 'space') c.window.setNewChatSpaceId('other-space');
    if (change === 'recipient') c.setChatRecipient('new-chat', { kind: 'agent', id: 'manual-recipient' });
    h.input.value = 'Keep the current draft'; const before = h.read();
    for (const callback of h.timers.splice(0)) callback();
    expect(h.input.value).toBe('Keep the current draft'); expect(h.read()).toEqual(before);
    expect(c.handleNewChatSubmit).not.toHaveBeenCalled();
  });

  it('drops the queued 80ms example after leaving and returning to the identical committed context', async () => {
    const h = agentUseHarness({ realInitialMessage: true }); const c = h.context;
    await c.useAgent('bot-a', 'Old example');
    expect(c.setTimeout.mock.calls.filter(([, delay]: any[]) => delay === 80)).toHaveLength(1);
    expect(c.handleNewChatSubmit).not.toHaveBeenCalled();
    h.seed('keep committed draft', 'a'); const before = h.read(); const beforeText = h.input.value;
    h.view('auto'); h.view('new-chat');
    expect(c.currentUserId).toBe('user-1'); expect(c.currentCid).toBe('old-conversation');
    expect(h.read()).toEqual(before); expect(h.space()).toBe('');
    for (const callback of h.timers.splice(0)) callback();
    expect(h.input.value).toBe(beforeText); expect(h.read()).toEqual(before);
    expect(c.handleNewChatSubmit).not.toHaveBeenCalled(); expect(c.setView).toHaveBeenCalledOnce();
  });

  it('sends once in the committed native Use context after its intentional navigation', async () => {
    const h = agentUseHarness({ realInitialMessage: true }); const c = h.context;
    expect(c.currentView).toBe('agents');
    await c.useAgent('bot-a', 'Example for A');
    expect(c.currentView).toBe('new-chat');
    expect(c.setTimeout.mock.calls.filter(([, delay]: any[]) => delay === 80)).toHaveLength(1);
    expect(c.window.dispatchEvent).toHaveBeenCalledWith(expect.objectContaining({ type: 'cogseed:view-changed' }));
    for (const callback of h.timers.splice(0)) callback();
    expect(h.input.value).toBe('Example for A');
    expect(h.read().recipient.id).toBe('bot-a'); expect(c.handleNewChatSubmit).toHaveBeenCalledOnce();
    expect(h.invoke.mock.calls.some(([channel]) => /create|personal_bot\.open|send/.test(channel))).toBe(false);
  });
});


describe('Use history intent', () => {
  it.each([
    ['direct', 'success'], ['direct', 'failure'],
    ['recursive', 'success'], ['recursive', 'failure'],
  ])('ignores %s history %s after navigation withdraws Use', async (stage, outcome) => {
    const h = agentUseHarness(); const c = h.context;
    h.switch('source', 'source-space'); h.seed('source draft', 'source');
    c._conversationListLocalGeneration = 0;
    c._appendConversationSlice = vi.fn((rows: any[]) => { c.conversations.push(...rows); });
    c.document.addEventListener = vi.fn();
    c.window.syncAssistantShell = vi.fn();
    vm.runInContext(fs.readFileSync(path.join(root, 'src/renderer/modules/personal-bot-directory.js'), 'utf8'), c);
    const first = deferred<any>(); const retry = deferred<any>();
    const firstEntered = deferred<void>(); const retryEntered = deferred<void>(); let requests = 0;
    h.invoke.mockImplementation(async (channel: string) => {
      if (channel === 'personal_bot.list_bots') return { ok: true,
        bots: [{ agent_id: 'bot-a', name: 'A', source: 'custom', icon: 'a-portrait' }] };
      if (channel === 'personal_bot.list_sessions') {
        if (++requests === 1) { firstEntered.resolve(); return first.promise; }
        retryEntered.resolve(); return retry.promise;
      }
      return { ok: true };
    });
    const pending = c.useAgent('bot-a'); await firstEntered.promise;
    if (stage === 'recursive') {
      ++c._conversationListLocalGeneration;
      first.resolve({ ok: true, groups: [] }); await retryEntered.promise;
    }
    h.view('auto');
    const beforeShell = c.window.getPersonalBotShellContext(); const beforeDraft = h.read();
    const beforeConversations = structuredClone(c.conversations);
    c.window.syncAssistantShell.mockClear();
    (stage === 'direct' ? first : retry).resolve(outcome === 'success'
      ? { ok: true, groups: [{ space_id: 'source-space', total: 1, next_offset: null,
        sessions: [{ conversation_id: 'late-a-history', title: 'Late A history' }] }] }
      : { ok: false });
    await pending;
    expect(requests).toBe(stage === 'recursive' ? 2 : 1);
    expect(c.conversations).toEqual(beforeConversations);
    expect(c._appendConversationSlice).not.toHaveBeenCalled();
    expect(c.window.getPersonalBotShellContext()).toEqual(beforeShell);
    expect(c.window.syncAssistantShell).not.toHaveBeenCalled();
    expect(h.read()).toEqual(beforeDraft); expect(h.input.value).toBe('@source source draft');
    expect(h.space()).toBe('source-space'); expect(c.setView).not.toHaveBeenCalled();
    expect(c._sendNewChatInitialMessage).not.toHaveBeenCalled();
  });
});


function useRecoveryHarness() {
  const h = agentUseHarness(); const c = h.context;
  h.switch('bot-a', 'source-space'); h.seed('source draft', 'source');
  c.currentView = 'new-chat'; c.currentCid = null;
  c._conversationListLocalGeneration = 0;
  c._appendConversationSlice = (rows: any[]) => c.conversations.push(...rows);
  const sidebar = { innerHTML: '', querySelectorAll: () => [] };
  const getElement = c.document.getElementById;
  c.document.getElementById = (id: string) => id === 'conversation-list' ? sidebar : getElement(id);
  c.document.addEventListener = vi.fn();
  c.uiEmptyState = (options: any) => options.title;
  c.uiButton = c.uiIconButton = () => '';
  c.uiAccordion = (options: any) => options.items.map((item: any) => item.bodyHtml).join('');
  c._pbEsc = (value: any) => String(value);
  vm.runInContext(fs.readFileSync(path.join(root, 'src/renderer/modules/personal-bot-directory.js'), 'utf8'), c);
  return { ...h, sidebar };
}

describe('withdrawn Use read recovery', () => {
  it.each([
    ['directory', 'before-return', 'success'], ['directory', 'before-return', 'rejection'],
    ['directory', 'during-recovery', 'success'], ['directory', 'during-recovery', 'rejection'],
    ['history', 'before-return', 'success'], ['history', 'before-return', 'rejection'],
    ['history', 'during-recovery', 'success'], ['history', 'during-recovery', 'rejection'],
  ])('recovers %s with old %s %s without resuming Use or resetting a newer read', async (phase, order, outcome) => {
    const h = useRecoveryHarness(); const c = h.context;
    let rejectOld!: (error: Error) => void;
    const old = deferred<any>();
    const oldResponse = new Promise((resolve, reject) => { old.promise.then(resolve); rejectOld = reject; });
    const recovery = deferred<any>(); const entered = deferred<void>();
    const counts = { directory: 0, history: 0 };
    const bots = [{ agent_id: 'bot-a', name: 'A', source: 'custom' }];
    const history = { ok: true, groups: [{ space_id: 'source-space', space_name: 'Source', total: 1,
      next_offset: null, sessions: [{ conversation_id: 'recovered-history', title: 'Recovered' }] }] };
    h.invoke.mockImplementation(async (channel: string) => {
      const kind = channel === 'personal_bot.list_bots' ? 'directory'
        : channel === 'personal_bot.list_sessions' ? 'history' : null;
      if (!kind) return { ok: true };
      ++counts[kind];
      if (kind === phase) {
        if (counts[kind] === 1) { entered.resolve(); return oldResponse; }
        return recovery.promise;
      }
      return kind === 'directory' ? { ok: true, bots } : history;
    });
    const draft = h.read(); const pending = c.useAgent('bot-a', 'Old example');
    await entered.promise; h.view('auto');
    const releaseOld = () => outcome === 'rejection' ? rejectOld(new Error('withdrawn failure'))
      : old.resolve(phase === 'directory' ? { ok: true, bots } : history);
    if (order === 'before-return') { releaseOld(); await pending; }
    h.view('new-chat');
    expect(counts[phase as keyof typeof counts]).toBe(2);
    expect(h.sidebar.innerHTML).toContain(phase === 'history' ? 'directory_history_loading' : '');
    if (order === 'during-recovery') { releaseOld(); await pending; }
    h.view('new-chat');
    expect(counts[phase as keyof typeof counts]).toBe(2); // old completion cannot re-arm a newer read
    expect(h.read()).toEqual(draft); expect(c.setView).not.toHaveBeenCalled();
    expect(c._sendNewChatInitialMessage).not.toHaveBeenCalled();
    recovery.resolve(phase === 'directory' ? { ok: true, bots } : history);
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(c.window.getPersonalBotShellContext()).toMatchObject({ state: 'ready', selected: { agent_id: 'bot-a' } });
    expect(h.sidebar.innerHTML).not.toContain('directory_history_loading');
    expect(c.conversations.filter((row: any) => row.conversation_id === 'recovered-history')).toHaveLength(1);
    expect(h.read()).toEqual(draft); expect(h.input.value).toBe('@source source draft');
    expect(c.setView).not.toHaveBeenCalled(); expect(c._sendNewChatInitialMessage).not.toHaveBeenCalled();
    await c.window.navigatePersonalBot('bot-a');
    expect(counts[phase as keyof typeof counts]).toBe(2);
  });
});

it('keeps a default assistant draft when a single collaborator is selected or removed',()=>{
  const h=harness();h.switch(null,'space-a');
  h.context.window.getDefaultAssistantForTarget=(target:string)=>target==='new-chat'&&h.read().recipient.kind==='commander' ? {kind:'commander',id:'commander',name:'CogSeed'} : null;
  h.context.window.composerMembers.addMember('new-chat',{kind:'agent',id:'bot-a',name:'A'});
  expect(h.read().recipient.kind).toBe('commander');expect(h.space()).toBe('space-a');
  h.context.window.composerMembers.removeMember('new-chat','bot-a');
  expect(h.read().recipient.kind).toBe('commander');
  expect(h.invoke).not.toHaveBeenCalled();expect(h.apiFetch).not.toHaveBeenCalled();
});

it('keeps the default assistant name on the recipient chip when a collaborator is selected',()=>{
  const h=productionChipHarness();h.switch(null,'space-a');
  h.context.window.getDefaultAssistantForTarget=(target:string)=> target==='new-chat' ? {id:'commander',kind:'commander',name:'CogSeed'} : null;
  h.context.window.composerMembers.setMembers('new-chat',[{kind:'agent',id:'reviewer',name:'Reviewer'}]);
  h.render('new-chat');
  expect(h.chip.textContent).toBe('CogSeed');expect(h.host.badge.textContent).toBe('+1');
  expect(h.read().recipient.kind).toBe('commander');
});
