import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import vm from 'node:vm';
import { describe, expect, it } from 'vitest';

// Extract the external-agent slow/fail switch logic (switch card → abort →
// rebuild @newTarget → resend) plus the REAL handleChatSubmit submit flow
// from conversation.js and run it in a sandbox with mocked DOM / IPC. This
// reproduces the regression end-to-end: after 「切换并继续」, the resend must
// target the SELECTED agent (@ClaudeCode) — the stale recipient (the failed
// OpenCode) must not be re-injected through the mention rewrite, the
// structured recipient_agent_id, or the queue snapshot.
const conversationSource = readFileSync(
  resolve(__dirname, '../../src/renderer/modules/conversation.js'),
  'utf8',
);
const start = conversationSource.indexOf('function _slowSwitchHost');
const end = conversationSource.indexOf('\nasync function sendInConversation', start);
if (start < 0 || end < 0) throw new Error('could not locate slow-switch source range');
// The real A2A entry uses this earlier helper even for ordinary local drafts.
const lookupStart = conversationSource.indexOf('function _conversationById(');
const lookupEnd = conversationSource.indexOf('\nfunction _conversationOperationDialog(', lookupStart);
if (lookupStart < 0 || lookupEnd < 0) throw new Error('could not locate conversation lookup source range');
const switchSource = conversationSource.slice(lookupStart, lookupEnd) + '\n'
  + conversationSource.slice(start, end);

interface SwitchSandboxOpts {
  agents?: Array<Record<string, any>>;
  /** _recipientByCid[cid] entry (the stale recipient that must be dropped). */
  recipient?: Record<string, any> | null;
  /** _autoRecipientByCid entry (floor mirror that must be dropped). */
  autoRecipient?: Record<string, any> | null;
  /** Current draft; exact original task is seeded separately for switch fixtures. */
  composerText?: string;
  currentCid?: string;
  contacts?: Array<{ user_id: string; name: string }>;
}

function buildSwitchSandbox(opts: SwitchSandboxOpts = {}) {
  const cid = opts.currentCid ?? 'cid-x';
  const recipientByCid: Record<string, any> = {};
  if (opts.recipient) recipientByCid[cid] = opts.recipient;
  const autoRecipientByCid = new Map<string, any>();
  if (opts.autoRecipient) autoRecipientByCid.set(cid, opts.autoRecipient);
  const input = { value: String(opts.composerText || '') };
  const sent: Array<{ content: string; extra: Record<string, unknown> | undefined }> = [];
  const chipRenderCalls: string[] = [];
  const recipientSaveCalls: string[] = [];
  const chatAttachSetCalls: Array<{ cid: string; items: unknown }> = [];
  const toasts: string[] = [];

  const agents = Array.isArray(opts.agents) ? opts.agents : [];
  const composerMembers = {
    getMembers: () => [],
    mentionTableFrom: (items: Array<Record<string, any>>) => [...items]
      .filter((a) => a && a.agent_id && a.name)
      .sort((a, b) => String(b.name).length - String(a.name).length)
      .map((a) => ({ id: String(a.agent_id), name: String(a.name), aliases: [] })),
    mentionTokensIn: (text: string, table: Array<Record<string, string>>) => {
      const out: Array<Record<string, unknown>> = [];
      const src = String(text || '');
      for (let i = 0; i < src.length; i += 1) {
        if (src[i] !== '@') continue;
        const hit = table.find((entry) => src.slice(i + 1, i + 1 + entry.name.length) === entry.name);
        if (!hit) continue;
        const end = i + 1 + hit.name.length;
        out.push({ id: hit.id, name: hit.name, start: i, end, raw: src.slice(i, end) });
      }
      return out;
    },
    mentionIdsIn(text: string, table: Array<Record<string, string>>) {
      return new Set(this.mentionTokensIn(text, table).map((token: any) => token.id));
    },
    resetDraftTracking: () => {},
  };
  const activeRecipient = (): Record<string, any> =>
    recipientByCid[cid] || autoRecipientByCid.get(cid) || { kind: 'commander', id: '', name: '' };
  const sandbox: any = {
    Array, Math, String, Boolean, Number, Promise, Map, Set, console, JSON, Object, Date,
    _recipientByCid: recipientByCid,
    _autoRecipientByCid: autoRecipientByCid,
    _COMMANDER: { kind: 'commander', id: '', name: '' },
    _LEADING_MENTION_RE: /^@([A-Za-z0-9_一-鿿-]+)\s?/u,
    _agentsCache: agents,
    _groupMembersCache: new Map(),
    // _knownGroupActorLabel lives outside the extracted slice — mirror its
    // real behaviour (registry name lookup) so switch resend uses the same label.
    _knownGroupActorLabel: (_cid: string, actorId: string) => {
      const a = agents.find((x) => x && x.agent_id === actorId);
      return a && a.name ? String(a.name) : '';
    },
    DRAFT_CID: 'main_chat',
    currentCid: cid, currentView: 'conversation', currentUserId: 'legacy-account',
    conversations: [{ conversation_id: cid }],
    _quotesByCid: new Map(),
    _chatAttachments: new Map(),
    _persistQuoteDraft: () => {},
    _renderQuotePreview: () => {},
    t: (key: string) => String(key),
    escapeHtml: (s: unknown) => String(s),
    CSS: { escape: (s: string) => String(s) },
    uiToast: (message: string) => { toasts.push(message); },
    autoGrow: () => {},
    abortConvStream: () => {},
    apiFetch: async () => ({ json: async () => ({ ok: true, history: [] }) }),
    _historyRequestUrl: () => '',
    isConvPending: () => false,
    messageQueues: new Map(),
    enqueueMessage: () => {},
    _renderRecipientChip: () => { chipRenderCalls.push('chip'); },
    _saveRecipientMap: () => { recipientSaveCalls.push('save'); },
    _updateChatInputReserve: () => {},
    ensureModelConfigured: async () => true,
    _executionConfigForSend: () => null,
    // Submit-flow helpers that live OUTSIDE the extracted slice (mocked to
    // mirror their real routing semantics).
    _activeRecipient: () => activeRecipient(),
    _chatAttachList: () => [],
    // Draft restoration re-renders attachment chips through _chatAttachSet,
    // which lives outside the extracted slice. UI side effect only — record it
    // so the test can assert the restore path ran without touching the DOM.
    _chatAttachSet: (attachCid: string, items: unknown) => {
      chatAttachSetCalls.push({ cid: attachCid, items });
    },
    _chatAttachClear: () => {},
    _clearDraft: () => {},
    getChatUseSelections: () => [],
    transformWithChatUse: (s: string) => s,
    applyRecipientPrefix: (s: string) => s,
    _recipientPrefixName: (r: any) => {
      const a = agents.find((x) => x && x.agent_id === r.id);
      return a && a.name ? String(a.name) : (r.name || r.id || '');
    },
    _takeRecipientSnapshotForSend: () => {
      const r = activeRecipient();
      return r && r.kind === 'agent' ? { ...r } : { ...sandbox._COMMANDER };
    },
    _normaliseRecipientSnapshot: (snap: any) => snap || null,
    _recipientRoutingFields: (snap: any) => {
      if (!snap || snap.kind !== 'agent' || !snap.id) return {};
      if (snap.origin !== 'user_selection' && snap.origin !== 'cli_fallback') return {};
      return { recipient_agent_id: snap.id, recipient_origin: snap.origin };
    },
    // sendInCurrentConversation lives OUTSIDE the slice — capture what the
    // real handleChatSubmit actually routes.
    sendInCurrentConversation: async (content: string, extra?: Record<string, unknown>) => {
      sent.push({ content: String(content || ''), extra });
    },
    setTimeout: (fn: unknown, ms: number) => ({ unref: () => {} }),
    clearTimeout: () => {},
    document: {
      getElementById: (id: string) => (id === 'chat-input' ? input : null),
      querySelector: () => null,
      createElement: () => ({}),
    },
    window: {
      composerMembers,
      getComposerAgentList: () => agents,
      getComposerContactCandidates: () => opts.contacts || [],
    },
    _recipientDraftPick: () => null,
    _convLog: { info: () => {}, warn: () => {}, error: () => {} },
  };
  vm.runInNewContext(switchSource, sandbox, { filename: 'slow-switch.js' });
  // Legacy routing positives now carry real original-message/owner evidence;
  // the production resolver still performs its own exact history validation.
  const originalCard = (actorId: string, text: string) => {
    const card: any = { dataset: {}, isConnected: true, querySelectorAll: () => [], remove() { this.isConnected = false; } };
    const owner = { cid, actorId, turnId: 'legacy-turn', userId: sandbox.currentUserId,
      lifecycle: vm.runInNewContext('_slowSwitchLifecycle', sandbox), token: 1, card,
      failureMsgId: 'legacy-failure', sourceMsgId: 'legacy-user', runId: 'legacy-run',
      name: actorId, continuing: false, retired: false };
    card._slowSwitchOwner = owner;
    sandbox._fixtureOwner = owner;
    vm.runInNewContext('_slowSwitchOwners.set(_fixtureOwner.cid, _fixtureOwner)', sandbox);
    sandbox.apiFetch = async () => ({ json: async () => ({ ok: true, next_cursor: null, history: [
      { id: 'legacy-user', from: 'user', text, run_id: 'legacy-run' },
      { id: 'legacy-failure', from: actorId, turn_id: 'legacy-turn', run_id: 'legacy-run', text: '[p3394_gateway_error] unavailable' },
    ] }) });
    sandbox.abortConvStream = async (targetCid: string, options: any) => { sandbox._cleanupSlowSwitchForCid(targetCid, options); return true; };
    sandbox.sendInConversation = async (targetCid: string, content: string, extra: any) => {
      expect(targetCid).toBe(cid); sent.push({ content, extra }); return { started: true };
    };
    return card;
  };
  return { sandbox, cid, input, sent, chipRenderCalls, recipientSaveCalls, chatAttachSetCalls, toasts, originalCard };
}

describe('external-agent switch-and-continue routing', () => {
  it('resends to the SELECTED agent (@ClaudeCode), never the failed recipient (@OpenCode)', async () => {
    const { sandbox, cid, sent, recipientSaveCalls, chipRenderCalls, originalCard } = buildSwitchSandbox({
      agents: [
        { agent_id: 'a-opencode', name: 'OpenCode', runtime: { kind: 'p3394-gateway', cli: 'opencode' } },
        { agent_id: 'a-claude', name: 'ClaudeCode', runtime: { kind: 'p3394-gateway', cli: 'claude' } },
      ],
      // The failed external agent is ALSO the persisted/fallback recipient.
      recipient: { kind: 'agent', id: 'a-opencode', name: 'OpenCode', origin: 'cli_fallback' },
      composerText: '@OpenCode 帮我构建这个项目',
    });

    await sandbox._resolveSlowSwitchDecision(
      originalCard('a-opencode', '@OpenCode 帮我构建这个项目'),
      cid,
      'a-opencode',   // the failed actor
      'switch',
      'a-claude',     // what the user picked in the dropdown
    );

    // 1) The resend must address ClaudeCode — the old recipient must not be
    //    re-injected (previously handleChatSubmit rewrote it back to @OpenCode).
    expect(sent).toHaveLength(1);
    expect(sent[0].content).toBe('@ClaudeCode 帮我构建这个项目');
    // 2) The card's explicit choice authorizes exactly this structured target;
    // stale OpenCode must not override either route or visible @ mention.
    expect(sent[0].extra?.recipient_agent_id).toBe('a-claude');
    expect(sent[0].extra?.recipient_origin).toBe('user_selection');
    // 3) The stale recipient context is gone, so neither the mention rewrite
    //    nor the queue snapshot can hijack the resend. (The composer is cleared
    //    by the real handleChatSubmit after sending.)
    expect(sandbox._recipientByCid[cid]).toBeUndefined();
    expect(sandbox._autoRecipientByCid.get(cid)).toBeUndefined();
    expect(recipientSaveCalls.length).toBeGreaterThan(0);
    expect(chipRenderCalls.length).toBeGreaterThan(0);
  });

  it('keeps the auto floor-mirror recipient from hijacking the switch too', async () => {
    const { sandbox, cid, sent, originalCard } = buildSwitchSandbox({
      agents: [
        { agent_id: 'a-opencode', name: 'OpenCode', runtime: { kind: 'p3394-gateway', cli: 'opencode' } },
        { agent_id: 'a-hermes', name: 'Hermes', runtime: { kind: 'p3394-gateway', cli: 'hermes' } },
      ],
      autoRecipient: { kind: 'agent', id: 'a-opencode', name: 'OpenCode', origin: 'active_floor' },
      composerText: '继续',
    });

    await sandbox._resolveSlowSwitchDecision(
      originalCard('a-opencode', '继续'),
      cid,
      'a-opencode',
      'switch',
      'a-hermes',
    );

    expect(sent).toHaveLength(1);
    expect(sent[0].content).toBe('@Hermes 继续');
    expect(sent[0].extra?.recipient_agent_id).toBe('a-hermes');
    expect(sandbox._autoRecipientByCid.get(cid)).toBeUndefined();
  });

  it('resolves a leading mention against the live agent directory (rewrite guard)', () => {
    const { sandbox } = buildSwitchSandbox({
      agents: [
        { agent_id: 'a-claude', name: 'ClaudeCode', runtime: { kind: 'p3394-gateway', cli: 'claude' } },
      ],
    });
    // Valid explicit mention → must NOT be rewritten to the fallback recipient.
    expect(sandbox._leadingMentionResolvesAgent('@ClaudeCode 帮我做 X')).toBe(true);
    expect(sandbox._leadingMentionResolvesAgent('@claudecode 帮我做 X')).toBe(true);
    // Stale mention / plain text → rewrite may apply (old @ 前缀兜底).
    expect(sandbox._leadingMentionResolvesAgent('@DeletedAgent 帮我做 X')).toBe(false);
    expect(sandbox._leadingMentionResolvesAgent('帮我做 X')).toBe(false);
  });

  it('only drops the recipient when it actually is the failed actor', () => {
    const { sandbox, cid, recipientSaveCalls } = buildSwitchSandbox({
      agents: [
        { agent_id: 'a-opencode', name: 'OpenCode', runtime: { kind: 'p3394-gateway', cli: 'opencode' } },
      ],
      // User manually picked a DIFFERENT agent as recipient — must survive.
      recipient: { kind: 'agent', id: 'a-other', name: 'Other', origin: 'user_selection' },
    });

    sandbox._dropStaleSwitchRecipient(cid, 'a-opencode');

    expect(sandbox._recipientByCid[cid]).toEqual({
      kind: 'agent',
      id: 'a-other',
      name: 'Other',
      origin: 'user_selection',
    });
    expect(recipientSaveCalls).toHaveLength(0);
  });

  it('leaves manual @ mentions as visible prose without structured routing payload', async () => {
    const { sandbox, sent } = buildSwitchSandbox({
      agents: [
        { agent_id: 'a-codex', name: 'Codex', runtime: { kind: 'cli', cli: 'codex' } },
        { agent_id: 'a-verify', name: '集成验证Agent', runtime: { kind: 'in-process' } },
      ],
      composerText: '先由 @Codex 给出实现方案，再由 @集成验证Agent 按方案做验证，最后汇总。',
    });

    await sandbox.handleChatSubmit();

    expect(sent).toHaveLength(1);
    // Task 8：手打/粘贴的 @name 只是正文，不产生任何结构化路由身份
    // （chooser 侧车才授权点名），正文原样保留给收件人阅读。
    expect(sent[0].content).toContain('@Codex');
    expect(sent[0].content).toContain('@集成验证Agent');
    expect(sent[0].extra?.member_agent_ids).toBeUndefined();
    expect(sent[0].extra?.mention_agent_ids).toBeUndefined();
    expect(sent[0].extra?.recipient_agent_id).toBeUndefined();
  });

  it('keeps a manually typed contact out of local resend without structured authorization', async () => {
    const { sandbox, input, sent, toasts } = buildSwitchSandbox({
      contacts: [{ user_id: 'peer-remote', name: 'RemoteBob' }],
      composerText: '@RemoteBob hello',
    });

    await sandbox.handleChatSubmit();

    expect(sent).toHaveLength(0);
    expect(input.value).toBe('@RemoteBob hello');
    expect(toasts).toEqual(['composer.a2a.confirm_recipient']);
  });
});


function buildOwnershipSandbox() {
  const s = buildSwitchSandbox({ currentCid: 'cid-a', composerText: 'unrelated draft B', agents: [
    { agent_id: 'old', name: 'Old', enabled: true, runtime: { kind: 'p3394-gateway', cli: 'hermes' } },
    { agent_id: 'new', name: 'New', enabled: true, runtime: { kind: 'p3394-gateway', cli: 'codex' } },
  ], recipient: { kind: 'agent', id: 'old', origin: 'cli_fallback' } });
  const g = { ...s.sandbox };
  g.currentView = 'conversation'; g.currentUserId = 'account-a'; g.name = 'Old';
  const events = new Map<string, Array<(ev: any) => void>>();
  g.window.addEventListener = (name: string, fn: (ev: any) => void) => events.set(name, [...(events.get(name) || []), fn]);
  // Re-evaluate in a fresh realm with lifecycle listeners available at registration.
  const code = switchSource + conversationSource.slice(conversationSource.indexOf('async function sendInConversation('), conversationSource.indexOf('async function sendInCurrentConversation('));
  let host: any = null;
  const buttons = (html: string) => [...html.matchAll(/data-slow-decision="([^"]+)"/g)].map(m => ({
    dataset: { slowDecision: m[1] }, disabled: false, listeners: [] as Array<(ev: any) => void>,
    addEventListener(_name: string, fn: (ev: any) => void) { this.listeners.push(fn); },
    click() { for (const fn of this.listeners) fn({ preventDefault() {}, stopPropagation() {} }); },
  }));
  const node = (): any => {
    let html = ''; let controls: any[] = [];
    return { dataset: {}, children: [], parentElement: null, isConnected: true,
      set innerHTML(v: string) { html = v; this.children = []; controls = buttons(v); }, get innerHTML() { return html; },
      appendChild(n: any) { this.children.push(n); n.parentElement = this; },
      querySelectorAll(selector: string) { return selector.includes('button') || selector.includes('data-slow-decision') ? controls : []; },
      querySelector(selector: string) {
        if (selector.includes('data-role')) return { value: 'new' };
        return this.children.find((n: any) => selector.includes('chat-slow-switch') && (!selector.includes('data-actor-id') || selector.includes(n.dataset.actorId))) || null;
      },
      remove() { this.isConnected = false; if (this === host) host = null; if (this.parentElement) this.parentElement.children = this.parentElement.children.filter((n: any) => n !== this); },
    };
  };
  const wrap = { querySelector: (selector: string) => selector.includes('chat-slow-switch-host') ? host : null,
    insertBefore(n: any) { host = n; } };
  let draft = 'unrelated draft B', draftReads = 0, draftWrites = 0;
  const input: any = {};
  Object.defineProperty(input, 'value', { get() { draftReads++; return draft; }, set(v) { draftWrites++; draft = v; } });
  const effects: any = { aborts: [], sends: [], recipient: [], fallback: [] };
  g.document = { querySelector: () => wrap, createElement: node, getElementById: (id: string) => id === 'chat-input' ? input : null };
  g.uiButton = (o: any) => `<button data-slow-decision="${o.attrs?.['data-slow-decision'] || ''}"></button>`;
  g.uiSelect = (o: any) => `<div id="${o.id}" data-ui-select></div>`;
  g.hydrateUiFormSelects = () => [{ destroy() {}, setDisabled() {} }];
  g.performance = { now: () => 1 }; g._convChatCtrls = new Map(); g._notifyAgentRunFinished = () => {};
  const history = [
    { id: 'source-a', from: 'user', text: '@Old original task A', run_id: 'run-a', action_request_id: 'request-a' },
    { id: 'failure-a', from: 'old', turn_id: 'turn-a', run_id: 'run-a', text: '[p3394_gateway_error] original failure' },
    { id: 'source-b', from: 'user', text: 'later unrelated B', run_id: 'run-b' },
  ];
  let fetchHook: null | (() => Promise<any>) = null, jsonHook: null | (() => Promise<any>) = null;
  g.apiFetch = async (url: string) => {
    if (url.includes('/runtime')) return { json: async () => ({ ok: true, active_turns: [{ actor: 'old', turn_id: 'turn-a', msg_id: 'source-a' }] }) };
    if (fetchHook) return fetchHook();
    return { json: async () => jsonHook ? jsonHook() : ({ ok: true, history, next_cursor: null }) };
  };
  g._historyRequestUrl = (cid: string, before: any) => `/api/conversations/${cid}/history?before=${before}`;
  g.abortConvStream = async (cid: string, options: any) => { effects.aborts.push(cid); g._cleanupSlowSwitchForCid(cid, options); return true; };
  g._renderRecipientChip = () => effects.recipient.push('render'); g._saveRecipientMap = () => effects.recipient.push('save');
  g.sendInCurrentConversation = async (...args: any[]) => effects.fallback.push(args);
  vm.runInNewContext(code, g);
  g._makeConvChatController = (cid: string, options: any) => ({ send: async (content: string, extra: any) => {
    effects.sends.push({ cid, content, extra }); options.onStarted?.(); return { started: true };
  } });
  g._taskTurnStart = () => {};
  g._hasTaskIntent = () => true;
  g._tryA2AContactSend = async () => ({ handled: true });
  const show = (opts: any = {}) => {
    g._showSlowSwitchCard('cid-a', 'old', 'turn-a', 'Old', { reason: 'failed', failureMsgId: 'failure-a', runId: 'run-a', sourceMsgId: 'source-a', slowSwitchScope: vm.runInNewContext('({ userId: currentUserId, lifecycle: _slowSwitchLifecycle })', g), ...opts });
    return host?.children[0];
  };
  const view = (cid: string | null, nextView = 'conversation') => {
    g.currentView = nextView;
    for (const fn of events.get('cogseed:view-changed') || []) fn({ detail: { view: nextView, cid } });
    g.currentCid = cid;
  };
  const accountInit = (nextUserId = g.currentUserId) => {
    const boot = readFileSync(resolve(__dirname, '../../src/renderer/modules/boot.js'), 'utf8');
    const fn = /async function initUser\([\s\S]*?^}/m.exec(boot)![0];
    g._bootLog = { info() {}, error() {} };
    // Same UID re-init enters the actual production lifecycle seam.
    const oldFetch = g.apiFetch;
    g.apiFetch = async () => ({ json: async () => ({ ok: true, user_id: nextUserId }) });
    const done = vm.runInNewContext(`(${fn})()`, g);
    g.apiFetch = oldFetch;
    return done;
  };
  return { g, effects, history, show, view, accountInit, input,
    card: () => host?.children[0],
    switch: (card: any) => g._resolveSlowSwitchDecision(card, 'cid-a', 'old', 'switch', 'new'),
    counters: () => ({ reads: draftReads, writes: draftWrites }), resetCounters: () => { draftReads = 0; draftWrites = 0; },
    hookFetch: (fn: any) => { fetchHook = fn; }, hookJson: (fn: any) => { jsonHook = fn; },
  };
}

describe('W3b slow switch ownership', () => {
  it('resolves exact A before abort and sends once to selected target and fixed CID without touching draft', async () => {
    const s = buildOwnershipSandbox(), card = s.show();
    await s.switch(card); await s.switch(card);
    expect(s.effects.aborts).toEqual(['cid-a']);
    expect(s.effects.sends).toEqual([expect.objectContaining({ cid: 'cid-a', content: '@New original task A', extra: expect.objectContaining({ recipient_agent_id: 'new' }) })]);
    expect(s.effects.fallback).toEqual([]); expect(s.counters()).toEqual({ reads: 0, writes: 0 });
  });
  it.each(['missing', 'deleted', 'ambiguous', 'wrong-run', 'wrong-failure'])('refuses %s origin before abort/recipient/draft/send', async shape => {
    const s = buildOwnershipSandbox();
    if (shape === 'missing') s.history.splice(0, 1);
    if (shape === 'deleted') Object.assign(s.history[0], { deleted_at: 'now' });
    if (shape === 'ambiguous') { s.history.push({ ...s.history[0], id: 'another' }); }
    if (shape === 'wrong-run') s.history[0].run_id = 'wrong';
    if (shape === 'wrong-failure') s.history[1].turn_id = 'other';
    const card = s.show({ sourceMsgId: shape === 'ambiguous' ? '' : 'source-a' });
    await s.switch(card);
    expect(s.effects.aborts).toEqual([]); expect(s.effects.sends).toEqual([]); expect(s.effects.recipient).toEqual([]);
    expect(s.counters()).toEqual({ reads: 0, writes: 0 });
  });
  it.each(['new-cid', 'same-cid-reentry', 'same-uid-init', 'changed-account'])('retained old click has zero effects after %s', async change => {
    const s = buildOwnershipSandbox(), card = s.show();
    if (change === 'same-uid-init') await s.accountInit();
    else if (change === 'changed-account') s.g.currentUserId = 'account-b';
    else { s.view('cid-b'); if (change === 'same-cid-reentry') s.view('cid-a'); }
    await s.switch(card);
    expect(s.effects.aborts).toEqual([]); expect(s.effects.sends).toEqual([]); expect(s.effects.recipient).toEqual([]);
    expect(s.counters()).toEqual({ reads: 0, writes: 0 });
  });
  it.each(['fetch', 'json', 'abort', 'idle'])('checks owner after %s await before subsequent side effects', async point => {
    const s = buildOwnershipSandbox(), card = s.show();
    if (point === 'fetch') s.hookFetch(async () => { s.view('cid-b'); return { json: async () => ({ ok: true, history: s.history, next_cursor: null }) }; });
    if (point === 'json') s.hookJson(async () => { s.view('cid-b'); return { ok: true, history: s.history, next_cursor: null }; });
    if (point === 'abort') s.g.abortConvStream = async () => { s.effects.aborts.push('cid-a'); s.view('cid-b'); return true; };
    if (point === 'idle') s.g._waitForConversationIdle = async () => { s.view('cid-b'); return true; };
    await s.switch(card);
    expect(s.effects.aborts).toHaveLength(point === 'fetch' || point === 'json' ? 0 : 1);
    expect(s.effects.sends).toEqual([]); expect(s.effects.recipient).toEqual([]); expect(s.effects.fallback).toEqual([]);
    expect(s.counters()).toEqual({ reads: 0, writes: 0 });
  });
  it('new same-CID submit retires A synchronously before its first await, including late A failure', async () => {
    const s = buildOwnershipSandbox(), card = s.show();
    let release!: (x: any) => void;
    s.g._tryA2AContactSend = () => new Promise(r => { release = r; });
    const b = s.g.handleChatSubmit();
    // Preserve B's first deferred call; an unsafe old resolver must fail by
    // observed effects, not hang on a second fake A2A preflight.
    s.g._tryA2AContactSend = async () => ({ handled: true });
    s.resetCounters(); await s.switch(card);
    s.show(); // delayed A failure cannot mint a second executable card
    expect(s.card()).toBeUndefined();
    expect(s.effects.aborts).toEqual([]); expect(s.effects.sends).toEqual([]); expect(s.counters()).toEqual({ reads: 0, writes: 0 });
    release({ handled: true }); await b;
  });
  it('programmatic send retires A before its first await/queue', async () => {
    const s = buildOwnershipSandbox(), card = s.show();
    s.g.isConvPending = () => true;
    // Busy is an observation here; do not enter the legacy timer-only idle
    // poll in this sandbox whose fake timers intentionally never tick.
    s.g._waitForConversationIdle = async () => true;
    await s.g.sendInConversation('cid-a', 'new B', { recipient_agent_id: 'new' });
    s.resetCounters(); await s.switch(card); s.show();
    expect(s.card()).toBeUndefined(); expect(s.effects.aborts).toEqual([]); expect(s.effects.sends).toEqual([]);
    expect(s.counters()).toEqual({ reads: 0, writes: 0 });
  });
  it('uses bounded cursor history, refusing repeated cursor or incomplete uniqueness rather than latest user', async () => {
    const s = buildOwnershipSandbox(); let pages = 0;
    s.hookJson(async () => { pages++; return { ok: true, history: [], next_cursor: 10 }; });
    await s.switch(s.show({ sourceMsgId: '' }));
    expect(pages).toBeLessThanOrEqual(4); expect(s.effects.aborts).toEqual([]); expect(s.effects.sends).toEqual([]);
  });
});


describe('W3b runtime ownership revision', () => {
  it.each(['other-actor', 'same-actor-nested'])('preserves exact A alongside %s and still routes the original task once', async kind => {
    const s = buildOwnershipSandbox(), a = s.show();
    s.g._observeSlowSwitchTurns('cid-a', [
      { actor: 'old', turn_id: 'turn-a', msg_id: 'source-a' },
      { actor: kind === 'other-actor' ? 'other' : 'old', turn_id: 'nested-turn', msg_id: 'nested-source' },
    ]);
    expect(s.card()).toBe(a);
    await s.switch(a);
    expect(s.effects.sends).toEqual([expect.objectContaining({ cid: 'cid-a', content: '@New original task A' })]);
  });
  it('retires A only when a same-actor replacement is present without exact A', async () => {
    const s = buildOwnershipSandbox(), a = s.show();
    s.g._observeSlowSwitchTurns('cid-a', [{ actor: 'old', turn_id: 'turn-b', msg_id: 'source-b' }]);
    await s.switch(a); s.show();
    expect(s.card()).toBeUndefined(); expect(s.effects.aborts).toEqual([]); expect(s.effects.sends).toEqual([]);
  });
  it('an unrelated actor alone does not prove A was replaced; explicit user submit still retires CID', async () => {
    const s = buildOwnershipSandbox(), a = s.show();
    s.g._observeSlowSwitchTurns('cid-a', [{ actor: 'other', turn_id: 'other-turn', msg_id: 'other-source' }]);
    expect(s.card()).toBe(a);
    await s.g.handleChatSubmit(); s.resetCounters(); await s.switch(a); s.show();
    expect(s.card()).toBeUndefined(); expect(s.effects.aborts).toEqual([]); expect(s.effects.sends).toEqual([]);
    expect(s.counters()).toEqual({ reads: 0, writes: 0 });
  });
  it('account B can reuse opaque CID/actor/turn retired by A while A retained click remains inert', async () => {
    const s = buildOwnershipSandbox(), a = s.show();
    await s.accountInit(); // retires with captured account A identity
    s.g.currentUserId = 'account-b';
    s.history[0].text = '@Old account B original';
    const b = s.show();
    expect(b).toBeTruthy(); expect(b).not.toBe(a);
    await s.switch(a); expect(s.effects.aborts).toEqual([]);
    await s.switch(b);
    expect(s.effects.sends).toEqual([expect.objectContaining({ cid: 'cid-a', content: '@New account B original', extra: expect.objectContaining({ recipient_agent_id: 'new' }) })]);
  });
  it('account A pending source query cannot resume or retire B after same-tuple reuse', async () => {
    const s = buildOwnershipSandbox(), a = s.show();
    let release!: (x: any) => void;
    s.hookFetch(() => new Promise(r => { release = r; }));
    const pendingA = s.switch(a);
    await s.accountInit(); s.g.currentUserId = 'account-b'; s.hookFetch(null);
    s.history[0].text = '@Old account B task';
    const b = s.show(); expect(b).toBeTruthy();
    release({ json: async () => ({ ok: true, history: s.history, next_cursor: null }) }); await pendingA;
    expect(s.card()).toBe(b); expect(s.effects.aborts).toEqual([]);
    await s.switch(b);
    expect(s.effects.sends).toEqual([expect.objectContaining({ content: '@New account B task' })]);
  });
  it('source cache from A cannot supply the original pointer for B under the same opaque tuple', async () => {
    const s = buildOwnershipSandbox();
    s.g._observeSlowSwitchTurns('cid-a', [{ actor: 'old', turn_id: 'turn-a', msg_id: 'source-a' }]);
    s.g.currentUserId = 'account-b';
    const b = s.show({ sourceMsgId: '' });
    expect(b?._slowSwitchOwner.sourceMsgId).toBe('');
    s.history[0].text = '@Old B authoritative source';
    await s.switch(b);
    expect(s.effects.sends).toEqual([expect.objectContaining({ content: '@New B authoritative source' })]);
  });
});


// Retain the real primary/observer registrations, real SSE reader/receive and
// real buffer/replay/runtime functions. Only DOM leaf rendering and IPC bytes
// are fake; W3b classification and scope checks are never stubbed.
function buildIngressSandbox(realRecovery = false) {
  const s = buildOwnershipSandbox(), g = s.g;
  const slice = (start: string, end: string) => {
    const a = conversationSource.indexOf(start), b = conversationSource.indexOf(end, a);
    if (a < 0 || b < 0) throw new Error('ingress source seam missing: ' + start);
    return conversationSource.slice(a, b);
  };
  const code = slice('function _groupEventDedupeKey(', '\n// Mirror of the carve-outs')
    + slice('function _stopGroupEventObserver(', '\nfunction _conversationRuntimeIsActive(')
    + slice('function _conversationRuntimeIsActive(', '\nfunction _captureConversationRuntimeRead(')
    + slice('function _captureConversationRuntimeRead(', '\nasync function _readConversationRuntime(')
    + slice('async function _readConversationRuntime(', '\nasync function _syncPendingActorsFromRuntime(')
    + slice('function _handleStreamEvent(', '\n// Per-(cid, turn)')
    + slice('function _eventTurnId(', '\n// A persisted turn-end')
    + slice('function _normaliseActiveTurns(', '\n// A live placeholder')
    + slice('function _handleGroupBusEvent(', '\n// Append a "view details" chip')
    + slice('function createChatController(', '\nfunction _handleStreamEvent(')
    + slice('function _observeConversationRunFromPlanAction(', '\nwindow.ConversationRuntime =')
    + slice('function abortConvStream(', '\n// Refresh the existing row')
    + slice('function _finishStreamingMsg(', '\n// One-shot re-check')
    + slice('function _observerShouldDeferCleanup(', '\nconst _taskTurnRuns');
  const timers: Array<{ fn: () => any; ms: number }> = [];
  const warnings: any[] = [], requests: any[] = [], streams: any[] = [], runtimeRequests: any[] = [];
  const placeholder = () => ({ dataset: {} as any, parentElement: {}, querySelector: () => null, querySelectorAll: () => [], remove() {} });
  Object.assign(g, {
    TextDecoder, AbortController, structuredClone,
    pendingConvs: new Map(), conversationStopRequests: new Map(), unconfirmedConversationStops: new Set(), _groupObserverCtrls: new Map(), _groupPlaceholders: new Map(), _groupEventDedupe: new Map(),
    _runtimeReadTokens: new Map(), _runtimeSnapshotRevisions: new Map(), _latestRuntimeActive: new Map(), _latestInFlight: new Map(),
    _busTerminalRuntimeReads: new Map(), _backgroundGroupEventBuffers: new Map(), _backgroundGroupEventKeys: new Map(),
    _serverFloorByCid: new Map(), _lastGroupWorkEventAt: new Map(),
    BACKGROUND_GROUP_EVENT_BUFFER_LIMIT: 1200,
    _hasConversationRuntimeSnapshot: (v: any) => !!v && v.ok !== false,
    _conversationRuntimeIsActive: (v: any) => v?.processing === true || (v?.active_turns || []).length > 0,
    _setConvWaitingApproval() {}, setGroupConversationBusy() {}, _updateConvSidebarBadge() {}, _updateConvSendUI() {},
    startPolling() {}, stopPolling() {}, _refreshTaskSurfacesAfterAbort() {}, _dispatchNextQueued() {}, _startRuntimeActorRecovery() {}, _stopRuntimeActorRecovery() {}, _stopGroupEventObserver() {},
    _hasRenderedTerminalTurn: () => false, _rememberLiveBusMsgId() {}, _bumpConvToTop() {}, _scheduleConversationInfoFileRefresh() {},
    _normalizeCreatedAgents: () => null, _normalizeCreatedSkills: () => null, _rememberGroupEventIfDuplicate: () => false,
    _groupMessageSystemKind: () => 'kstar_review', _consumeActorPlaceholder: () => null,
    _evaluateAutoRecipient: () => s.effects.recipient.push('floor'),
    _yieldedFloorActor: () => '', _phKey: (cid: string, actor: string, turn?: string) => cid + ':' + (turn || actor),
    _normaliseTurnId: (v: any) => String(v || ''), _removeEmptyActorPlaceholder() {}, isGroupConversationBusy: () => true,
    _ensureActorPlaceholder: placeholder, _streamingAppendFinalDelta() {}, _streamingAppendProgress() {}, _streamingUpdateActivity() {},
    _streamingSetError() {}, _streamingMarkAborted() {}, _forgetChatStreamAnchors() {}, _injectUserTaskRefFeedback() {},
    _taskTurnRecordStreamEvent() {}, _taskTurnFinish() {}, _finishStreamingMsg(cid: string) { g.pendingConvs.delete(cid); }, _scheduleHistoryReconcileAfterStream() {},
    _scheduleBackendRunRediscovery() {}, _settleDanglingActorPlaceholders() {}, _healStaleGroupBusy() {}, _removeEmptyStreamingPlaceholder() {}, _observerShouldDeferCleanup: () => true,
    _isUndedupableLiveEvent: () => false, _createStreamingAssistantMessage: placeholder,
    _chatStreamAnchors: new Map(), _chatAnchorKey: (cid: string, turn: string) => cid + ':' + turn,
    _recipientDraftPick: () => null,
    nowIsoLocal: () => '2026-01-01T00:00:00',
    setTimeout: (fn: () => void, ms: number) => { timers.push({ fn, ms }); return { unref() {} }; }, clearTimeout() {},
  });
  g._convLog = { info() {}, error: (...x: any[]) => warnings.push(x), warn: (...x: any[]) => warnings.push(x) };
  vm.runInNewContext(code, g);
  // Use the actual lexical registry created by production switchSource.
  // A same-named sandbox property is not the controller's registration slot.
  g._convChatCtrls = vm.runInNewContext('_convChatCtrls', g);
  if (realRecovery) {
    // Scheduler/IPC/DOM are boundaries; recovery, sync and observer are the
    // actual production chain, including the existing pending predicate.
    const stateSource = readFileSync(resolve(__dirname, '../../src/renderer/modules/state.js'), 'utf8');
    g.groupBusyConvs = new Map(); g._runtimeRecoveryTimers = new Map();
    vm.runInNewContext(stateSource.slice(stateSource.indexOf('function isGroupConversationBusy('), stateSource.indexOf('function _isPlainComposerEnter('))
      + slice('function _stopRuntimeActorRecovery(', '\nfunction _stopGroupEventObserver(')
      + slice('async function _syncPendingActorsFromRuntime(', '\nasync function _evaluateAutoRecipient('), g);
    g._mountCollaborationStatusCard = () => {};
    g._refreshGroupMembers = async () => {};
  }
  g._makeStreamPaintYield = () => () => null;
  const realCreate = g.createChatController;
  g.createChatController = (config: any) => realCreate({ ...config,
    historyEl: { dataset: {} }, inputEl: null, sendBtnEl: null,
    features: { ...config.features, bindInput: false, scrollPin: false },
    hooks: { ...config.hooks, appendHistoryMessage: placeholder },
  });
  const make = /function _makeConvChatController\([\s\S]*?^}/m.exec(conversationSource)![0];
  const realMake = vm.runInNewContext(`(${make})`, g);
  const baseFetch = g.apiFetch;
  let deferRuntime = false;
  const settle = async (pred: () => boolean, label: string) => {
    for (let i = 0; i < 150; i++) { if (pred()) return; await Promise.resolve(); }
    throw new Error('fixture did not reach ' + label + '; warnings=' + JSON.stringify(warnings));
  };
  function pipe(signal: AbortSignal) {
    let waiting: ((value: any) => void) | null = null;
    const queue: any[] = [];
    const p: any = { signal, reads: 0, closed: false, read() {
      p.reads++;
      if (queue.length) return Promise.resolve(queue.shift());
      return new Promise(resolve => { waiting = resolve; });
    } };
    const offer = (v: any) => { if (waiting) { const next = waiting; waiting = null; next(v); } else queue.push(v); };
    p.emit = async (frame: any) => {
      const nextRead = p.reads + 1;
      offer({ done: false, value: new TextEncoder().encode('data: ' + JSON.stringify(frame) + '\n\n') });
      await settle(() => p.reads >= nextRead, 'next registered reader pull');
    };
    p.end = async () => { offer({ done: true }); for (let i = 0; i < 30; i++) await Promise.resolve(); };
    return p;
  }
  g.apiFetch = async (url: string, options: any = {}) => {
    if (url.endsWith('/events/stream') || url.endsWith('/send/stream')) {
      const p = pipe(options.signal); streams.push(p); requests.push({ url, body: JSON.parse(options.body) });
      return { ok: true, body: { getReader: () => p } };
    }
    if (url.endsWith('/abort')) { s.effects.aborts.push('canonical:' + g.currentUserId); return { ok: true, json: async () => ({ ok: true }) }; }
    if (url.endsWith('/runtime') && deferRuntime) return new Promise(resolve => runtimeRequests.push({ resolve }));
    return baseFetch(url, options);
  };
  const primary = async () => {
    const at = streams.length, ctrl = realMake('cid-a');
    g._convChatCtrls.set('cid-a', ctrl);
    const done = ctrl.send('fixture task', { recipient_agent_id: 'old', submit_request_id: 'fixture-request' });
    await settle(() => streams.length > at && streams[at].reads > 0, 'primary registered reader');
    const p = streams[at];
    await p.emit({ type: 'accepted', accepted: true, cid: 'cid-a', submit_request_id: 'fixture-request' });
    return { ctrl, p, done, emit: (ev: any) => p.emit({ type: 'event', event: { stream: 'group', data: ev } }) };
  };
  const observer = async () => {
    const at = streams.length;
    const ctrl = g._observeConversationRunFromPlanAction('cid-a', { attachExisting: true, allowWithController: true, source: 'fixture' });
    if (!ctrl) return null;
    await settle(() => streams.length > at && streams[at].reads > 0, 'observer registered reader');
    const p = streams[at]; return { ctrl, p, emit: (ev: any) => p.emit(ev) };
  };
  const recoveryTick = async () => {
    const tick = timers.filter(t => t.ms === 150).pop();
    if (!tick) throw new Error('fixture missing actual registered recovery tick');
    const at = streams.length, pending = g.pendingConvs.get('cid-a');
    await tick.fn();
    await settle(() => streams.length > at && streams[at].reads > 0, 'recovery-created observer reader');
    const p = streams[at];
    return { tick, pending, p, emit: (ev: any) => p.emit(ev) };
  };
  const snapshot = (turn = 'shared-turn', source = 'source-a') => ({ type: 'state_changed', state: { status: 'running', in_flight: ['old'] }, active_turns: [{ actor: 'old', turn_id: turn, msg_id: source }] });
  const process = (type = 'progress') => ({ type: 'process', actor: 'old', turn_id: 'shared-turn', data: { type, text: 'working' } });
  const failure = () => ({ type: 'message', source_msg_id: 'source-A', turn_id: 'shared-turn', turn_end: true, msg: { id: 'failure-A', from: 'old', turn_id: 'shared-turn', run_id: 'run-A', text: '[p3394_gateway_error] late A' } });
  const showFrom = async (transport: any) => {
    await transport.emit(snapshot()); await transport.emit(process());
    const timer = timers.filter(t => t.ms === 120000).pop();
    if (!timer) throw new Error('fixture missing real slow watch; warnings=' + JSON.stringify(warnings));
    timer.fn(); const card = s.card();
    if (!card) throw new Error('fixture slow card not shown; warnings=' + JSON.stringify(warnings));
    return card;
  };
  const cache = () => vm.runInNewContext('[..._slowSwitchSources.entries()]', g);
  const clearEffects = () => { for (const key of ['aborts', 'sends', 'recipient', 'fallback']) s.effects[key].length = 0; s.resetCounters(); };
  return { ...s, primary, observer, snapshot, process, failure, showFrom, cache, requests, warnings, timers, recoveryTick,
    deferRuntime: () => { deferRuntime = true; }, runtimeRequests, clearEffects };
}

describe('W3b event ingress revision', () => {
  it.each(['different-uid', 'same-uid-epoch', 'same-epoch-controller'])('old real primary reader cannot mutate B after %s; B registered reader remains live', async variant => {
    const s = buildIngressSandbox(), a = await s.primary();
    if (variant !== 'same-epoch-controller') await s.accountInit(variant === 'different-uid' ? 'account-b' : 'account-a');
    const b = await s.primary(), card = await s.showFrom(b), owner = card._slowSwitchOwner;
    s.clearEffects();
    await a.emit(s.snapshot('old-A-turn', 'poison-A')); await a.emit(s.process('delta')); await a.emit(s.failure());
    await a.p.end(); const result = await a.done;
    expect(s.card()).toBe(card); expect(owner.retired).toBe(false);
    expect(s.cache().some((entry: any) => entry[1] === 'poison-A')).toBe(false);
    expect(s.effects).toEqual({ aborts: [], sends: [], recipient: [], fallback: [] }); expect(s.counters()).toEqual({ reads: 0, writes: 0 });
    expect(a.p.signal.aborted).toBe(false); expect(result).toMatchObject({ accepted: true, aborted: false });
    await b.emit(s.process('delta')); expect(s.card()).toBeUndefined();
    await b.p.end(); await b.done;
    expect(s.warnings).toEqual([]); expect(JSON.stringify(s.requests)).not.toContain('lifecycle');
  }, 2000);
  it.each(['different-uid', 'same-uid-epoch'])('old real observer and its queued replay cannot mutate B after %s; fresh observer replaces stale record', async variant => {
    const s = buildIngressSandbox(), a = await s.observer(); expect(a).toBeTruthy();
    s.view('away'); await a!.emit(s.failure()); // actual off-view production buffer
    expect(s.g._backgroundGroupEventBuffers.get('cid-a')).toHaveLength(1);
    await s.accountInit(variant === 'different-uid' ? 'account-b' : 'account-a'); s.view('cid-a');
    const b = await s.observer(); expect(b).toBeTruthy();
    const card = await s.showFrom(b), owner = card._slowSwitchOwner;
    s.clearEffects();
    s.g._replayBufferedGroupEvents('cid-a');
    expect(s.g._backgroundGroupEventBuffers.has('cid-a')).toBe(false);
    await a!.emit(s.snapshot('old-A-turn', 'poison-A')); await a!.emit(s.process('delta')); await a!.emit(s.failure());
    await a!.p.end();
    expect(s.card()).toBe(card); expect(owner.retired).toBe(false);
    expect(s.cache().some((entry: any) => entry[1] === 'poison-A')).toBe(false);
    expect(s.effects).toEqual({ aborts: [], sends: [], recipient: [], fallback: [] }); expect(s.counters()).toEqual({ reads: 0, writes: 0 });
    expect(a!.p.signal.aborted).toBe(false);
    await b!.emit(s.process('delta')); expect(s.card()).toBeUndefined(); await b!.p.end();
    expect(s.warnings).toEqual([]); expect(JSON.stringify(s.requests)).not.toContain('lifecycle');
  }, 2000);
  it.each(['different-uid', 'same-uid-epoch'])('B observer-only switch uses canonical B abort without invoking retained A controller after %s', async variant => {
    const s = buildIngressSandbox(), a = await s.primary();
    let aLocalAborts = 0; const originalAbort = a.ctrl.abort;
    a.ctrl.abort = () => { aLocalAborts++; originalAbort(); };
    await s.accountInit(variant === 'different-uid' ? 'account-b' : 'account-a');
    const b = await s.observer(); expect(b).toBeTruthy();
    const card = await s.showFrom(b);
    s.clearEffects();
    await s.switch(card);
    expect(aLocalAborts).toBe(0); expect(a.p.signal.aborted).toBe(false);
    expect(s.effects.aborts).toEqual(['canonical:' + s.g.currentUserId]);
    expect(s.effects.sends).toEqual([expect.objectContaining({ cid: 'cid-a', content: '@New original task A', extra: expect.objectContaining({ recipient_agent_id: 'new' }) })]);
    expect(s.effects.fallback).toEqual([]); expect(s.counters()).toEqual({ reads: 0, writes: 0 });
    await a.p.end(); await a.done; await b!.p.end();
    expect(s.warnings).toEqual([]);
  }, 2000);
  it('old canonical stop ack cannot settle B or satisfy a fresh B stop', async () => {
    const s = buildIngressSandbox(), a = await s.primary();
    let resolveA: any; const baseFetch = s.g.apiFetch;
    s.g.apiFetch = (url: string, opts: any) => url.endsWith('/abort')
      ? new Promise(resolve => { resolveA = resolve; }) : baseFetch(url, opts);
    const oldStop = s.g.abortConvStream('cid-a');
    for (let i = 0; i < 10 && !resolveA; i++) await Promise.resolve();
    expect(resolveA).toBeTypeOf('function');
    await s.accountInit('account-b');
    const b = await s.primary(), card = await s.showFrom(b);
    s.g.apiFetch = baseFetch;
    resolveA({ ok: true, json: async () => ({ ok: true }) });
    expect(await oldStop).toBe(false); expect(s.card()).toBe(card);
    const freshStop = s.g.abortConvStream('cid-a');
    expect(freshStop).not.toBe(oldStop); expect(await freshStop).toBe(true);
    expect(s.effects.aborts).toContain('canonical:account-b');
    await a.p.end(); await a.done; await b.p.end(); await b.done;
  }, 2000);
  it.each(['different-uid', 'same-uid-epoch'])('passive runtime registration captures %s scope and does not reuse old pending read', async variant => {
    const s = buildIngressSandbox(); s.deferRuntime();
    const old = s.g._reconcileBusTerminalRuntime('cid-a', () => {});
    await s.accountInit(variant === 'different-uid' ? 'account-b' : 'account-a');
    const card = s.show(), fresh = s.g._reconcileBusTerminalRuntime('cid-a', () => {});
    expect(s.runtimeRequests).toHaveLength(2); expect(fresh).not.toBe(old);
    s.runtimeRequests[1].resolve({ json: async () => ({ ok: true, processing: true, active_turns: [{ actor: 'old', turn_id: 'turn-a', msg_id: 'source-B' }] }) });
    await fresh;
    s.runtimeRequests[0].resolve({ json: async () => ({ ok: true, processing: true, active_turns: [{ actor: 'old', turn_id: 'old-A', msg_id: 'poison-A' }] }) });
    await old;
    expect(s.card()).toBe(card); expect(s.cache().some((entry: any) => entry[1] === 'poison-A')).toBe(false);
    expect(s.effects.aborts).toEqual([]); expect(s.effects.sends).toEqual([]);
  }, 2000);
});


describe('W3b recovery owner handoff', () => {
  it('actual primary startRecovery tick sync observer preserves normal process/failure and schedules recovery again', async () => {
    const s = buildIngressSandbox(true), a = await s.primary();
    const recovery = await s.recoveryTick();
    await recovery.emit(s.snapshot()); await recovery.emit(s.process());
    const slow = s.timers.filter(t => t.ms === 120000);
    expect(slow).toHaveLength(1);
    slow[0].fn(); expect(s.card()?.dataset.reason).toBe('slow');
    await recovery.emit(s.failure());
    expect(s.card()?.dataset.reason).toBe('failed');
    expect(s.timers.some(t => t.ms === 1000)).toBe(true);
    expect(s.g.pendingConvs.get('cid-a')).toBe(recovery.pending);
    await recovery.p.end(); await a.p.end(); await a.done;
    expect(s.warnings).toEqual([]);
  }, 2000);
  it('replaced pending/controller owner rejects old recovery tick and observer while real B recovery stays functional', async () => {
    const s = buildIngressSandbox(true), a = await s.primary(), old = await s.recoveryTick();
    const b = await s.primary(), fresh = await s.recoveryTick();
    await fresh.emit(s.snapshot()); await fresh.emit(s.process());
    const slow = s.timers.filter(t => t.ms === 120000).pop();
    expect(slow).toBeTruthy(); slow!.fn();
    const card = s.card(); expect(card?.dataset.reason).toBe('slow');
    const runtimeReads = s.g._runtimeReadTokens.get('cid-a'), timerCount = s.timers.length;
    s.clearEffects();
    await old.tick.fn();
    await old.emit(s.snapshot('old-A-turn', 'poison-A')); await old.emit(s.process('delta')); await old.emit(s.failure());
    expect(s.card()).toBe(card); expect(card._slowSwitchOwner.retired).toBe(false);
    expect(s.g._runtimeReadTokens.get('cid-a')).toBe(runtimeReads); expect(s.timers).toHaveLength(timerCount);
    expect(s.cache().some((entry: any) => entry[1] === 'poison-A')).toBe(false);
    expect(s.effects).toEqual({ aborts: [], sends: [], recipient: [], fallback: [] });
    expect(s.counters()).toEqual({ reads: 0, writes: 0 }); expect(old.p.signal.aborted).toBe(false);
    await fresh.emit(s.failure()); expect(s.card()?.dataset.reason).toBe('failed');
    expect(s.g.pendingConvs.get('cid-a')).toBe(fresh.pending);
    await old.p.end(); await a.p.end(); await a.done; await fresh.p.end(); await b.p.end(); await b.done;
    expect(s.warnings).toEqual([]);
  }, 2000);
});


// Real observer registration/stop/settlement, with only canonical IPC held.
function buildObserverStopSandbox() {
  const s = buildIngressSandbox(true), g = s.g, baseFetch = g.apiFetch;
  const canonical: Array<{ resolve: (value: any) => void; reject: (error: Error) => void }> = [];
  const ui: any[] = [];
  for (const name of ['setGroupConversationBusy', '_refreshTaskSurfacesAfterAbort', '_scheduleHistoryReconcileAfterStream', '_updateConvSidebarBadge', '_updateConvSendUI', '_dispatchNextQueued', 'startPolling']) {
    const actual = g[name];
    g[name] = (...args: any[]) => { ui.push([name, ...args]); return actual(...args); };
  }
  g.apiFetch = (url: string, opts: any) => url.endsWith('/abort')
    ? new Promise((resolve, reject) => canonical.push({ resolve, reject })) : baseFetch(url, opts);
  const requested = async (count: number) => {
    for (let i = 0; i < 30; i++) await Promise.resolve();
    expect(canonical).toHaveLength(count);
  };
  const ack = (index: number) => canonical[index].resolve({ ok: true, json: async () => ({ ok: true }) });
  return { ...s, canonical, ui, requested, ack };
}

describe('W3b same-epoch observer stop ownership', () => {
  it.each(['ack', 'error'])('same-epoch B observer gets fresh canonical stop, A late %s has zero B settlement effects', async outcome => {
    const s = buildObserverStopSandbox(), a = await s.observer(); expect(a).toBeTruthy();
    const stopA = s.g.abortConvStream('cid-a'); await s.requested(1);
    const b = await s.observer(); expect(b).toBeTruthy();
    expect(s.g._convChatCtrls.has('cid-a')).toBe(false);
    const bPending = s.g.pendingConvs.get('cid-a');
    const stopB = s.g.abortConvStream('cid-a');
    expect(stopB).not.toBe(stopA); await s.requested(2);
    expect(s.g.abortConvStream('cid-a')).toBe(stopB); await s.requested(2);
    s.ui.length = 0;
    if (outcome === 'ack') s.ack(0); else s.canonical[0].reject(new Error('old A stop failed'));
    expect(await stopA).toBe(false);
    expect(s.ui).toEqual([]); expect(s.g.pendingConvs.get('cid-a')).toBe(bPending);
    expect(s.g.conversationStopRequests.get('cid-a')).toBe(stopB);
    expect(s.g.unconfirmedConversationStops.has('cid-a')).toBe(false);
    s.ack(1); expect(await stopB).toBe(true);
    await a!.p.end(); await b!.p.end(); expect(s.warnings).toEqual([]);
  }, 2000);
  it.each(['ack', 'error'])('A late %s cannot clear active B busy/card before B stops', async outcome => {
    const s = buildObserverStopSandbox(), a = await s.observer();
    const stopA = s.g.abortConvStream('cid-a'); await s.requested(1);
    const b = await s.observer(), card = await s.showFrom(b), pending = s.g.pendingConvs.get('cid-a');
    s.ui.length = 0;
    if (outcome === 'ack') s.ack(0); else s.canonical[0].reject(new Error('old A stop failed'));
    expect(await stopA).toBe(false); expect(s.ui).toEqual([]);
    expect(s.g.isGroupConversationBusy('cid-a')).toBe(true); expect(s.g.pendingConvs.get('cid-a')).toBe(pending);
    expect(s.card()).toBe(card); expect(s.g.unconfirmedConversationStops.has('cid-a')).toBe(false);
    const stopB = s.g.abortConvStream('cid-a'); await s.requested(2); s.ack(1); expect(await stopB).toBe(true);
    await a!.p.end(); await b!.p.end(); expect(s.warnings).toEqual([]);
  }, 2000);
  it('same-owner stop remains idempotent and acknowledges after its real observer self-settlement', async () => {
    const s = buildObserverStopSandbox(), a = await s.observer();
    const stop = s.g.abortConvStream('cid-a'); await s.requested(1);
    await a!.p.end(); // actual observer finally -> actual finishStreamingMsg
    expect(s.g.pendingConvs.has('cid-a')).toBe(false);
    expect(s.g.abortConvStream('cid-a')).toBe(stop); await s.requested(1);
    s.ack(0); expect(await stop).toBe(true); expect(s.warnings).toEqual([]);
  }, 2000);
  it('no-controller pending self-cleanup still accepts its own canonical acknowledgement', async () => {
    const s = buildObserverStopSandbox(), a = await s.observer();
    // Reload recovery shape: a proven current pending resource without a local
    // controller, as loadConversationHistory also creates. Keep real UID scope.
    s.g.pendingConvs.get('cid-a').controller = null;
    const stop = s.g.abortConvStream('cid-a'); await s.requested(1);
    expect(s.g.pendingConvs.has('cid-a')).toBe(false);
    expect(s.g.abortConvStream('cid-a')).toBe(stop); await s.requested(1);
    s.ack(0); expect(await stop).toBe(true); await a!.p.end(); expect(s.warnings).toEqual([]);
  }, 2000);
});
