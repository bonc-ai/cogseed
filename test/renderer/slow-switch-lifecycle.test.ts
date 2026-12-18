// SPDX-FileCopyrightText: 2026 CogSeed contributors
// SPDX-License-Identifier: MIT
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import vm from 'node:vm';
import { describe, expect, it } from 'vitest';

const source = readFileSync(resolve(__dirname, '../../src/renderer/modules/conversation.js'), 'utf8');
function range(start: string, end: string) {
  const from = source.indexOf(start), to = source.indexOf(end, from);
  if (from < 0 || to < 0) throw new Error('missing source range: ' + start);
  return source.slice(from, to);
}
function setup() {
  let host: any = null;
  const timers: Array<() => void> = [];
  const terminals = new Set<string>();
  const node = () => ({ dataset: {} as Record<string, string>, parentElement: {}, children: [] as any[],
    addEventListener() {}, querySelectorAll() { return []; }, querySelector() { return null; },
    remove() { if (host) host.children = host.children.filter((x: any) => x !== this); },
  });
  const wrap = { querySelector: (selector: string) => selector === '.chat-slow-switch-host' ? host : null, insertBefore(next: any) { host = next; } };
  const document = {
    querySelector: () => wrap,
    getElementById: (id: string) => id === 'chat-detail-wrap' ? wrap : null,
    createElement: () => {
      const n: any = node();
      n.appendChild = (child: any) => n.children.push(child);
      n.querySelector = (selector: string) => n.children.find((x: any) => {
        const actor = /data-actor-id="([^"]*)"/.exec(selector)?.[1];
        return !actor || actor === x.dataset.actorId;
      }) || null;
      Object.defineProperty(n, 'innerHTML', { set() { n.children = []; } });
      n.remove = () => { if (host === n) host = null; else if (host) host.children = host.children.filter((x: any) => x !== n); };
      return n;
    },
  };
  const listeners = new Map<string, Array<(event: any) => void>>();
  const sandbox: any = {
    currentView: 'conversation', currentUserId: 'account-a',
    currentCid: 'cid-a', conversations: [], document, window: { chatStreamHandleEvent() {}, addEventListener(name: string, fn: (event: any) => void) { listeners.set(name, [...(listeners.get(name) || []), fn]); } },
    CSS: { escape: String }, escapeHtml: String, t: String,
    uiButton: () => '<button></button>', uiSelect: () => '<div data-ui-select></div>', hydrateUiFormSelects: () => [], _agentsCache: [{ agent_id: 'external', name: 'External', runtime: { kind: 'cli' } }],
    setTimeout: (fn: () => void) => { timers.push(fn); return { unref() {} }; }, clearTimeout() {},
    _hasRenderedTerminalTurn: (_cid: string, turn: string) => terminals.has(turn),
    _knownGroupActorLabel: () => 'External', _updateChatInputReserve() {},
    _convLog: { info() {}, warn() {} },
    _lastGroupWorkEventAt: new Map(), _serverFloorByCid: new Map(), _recentLiveBusMsgIds: new Set(),
    _rememberLiveBusMsgId() {}, _bumpConvToTop() {}, _scheduleConversationInfoFileRefresh() {},
    _normalizeCreatedAgents: () => null, _normalizeCreatedSkills: () => null,
    _rememberGroupEventIfDuplicate: () => false, _groupMessageSystemKind: () => 'kstar_review',
    _consumeActorPlaceholder: () => null, _evaluateAutoRecipient() {},
    _removeEmptyActorPlaceholder() {}, isGroupConversationBusy: () => true,
    _ensureActorPlaceholder: () => node(), _streamingAppendFinalDelta() {}, _streamingAppendProgress() {},
    _streamingUpdateActivity() {}, _streamingSetFinal() {}, _streamingSetError() {},
    _normaliseTurnId: (v: any) => v == null ? '' : String(v),
  };
  const code = range('function _slowSwitchHost(', '\nasync function _resolveSlowSwitchDecision(')
    + range('const _EXT_SLOW_SWITCH_MS', '\n/** 切换重发前')
    + range('function _handleStreamEvent(', '\n// Per-(cid, turn)')
    + range('function _eventTurnId(', '\n// A persisted turn-end')
    + range('const _chatStreamAnchors', '\n/** 话权交给')
    + range('function _handleGroupBusEvent(', '\n// Append a "view details" chip');
  vm.runInNewContext(code, sandbox);
  // Synchronous local injections have explicit creation scope; transport
  // provenance is exercised separately through real registered readers.
  const localScope = () => vm.runInNewContext('({ userId: currentUserId, lifecycle: _slowSwitchLifecycle })', sandbox);
  const bus = (cid: string, msg: any, ev: any, opts: any = {}) => sandbox._handleGroupBusEvent(cid, msg, ev, { slowSwitchScope: localScope(), ...opts });
  const process = (turn: string, type = 'progress') => bus('cid-a', null,
    { type: 'process', actor: 'external', turn_id: turn, data: { type, text: 'working' } });
  const final = (turn: string, text = 'done') => bus('cid-a', null,
    { type: 'message', turn_id: turn, turn_end: true, msg: { from: 'external', text } });
  const chat = (turn: string, type: string, extra: any = {}) => sandbox._handleStreamEvent('cid-a', null,
    { type: 'event', event: { stream: 'chat', data: { type, turnId: turn, ...extra } } }, { actorIdentity: true, slowSwitchScope: localScope() });
  return { sandbox, timers, terminals, process, final, chat, listeners, bus, localScope, card: () => host?.children[0] };
}

describe('slow switch turn lifecycle through real event entry points', () => {
  it('removes an already displayed slow card on first same-turn delta', () => {
    const s = setup(); s.process('one'); s.timers[0]();
    expect(s.card()).toBeTruthy();
    const shown = s.card();
    s.process('one'); expect(s.card()).toBe(shown); expect(s.timers).toHaveLength(1);
    s.process('one', 'delta'); expect(s.card()).toBeUndefined();
    // A cancelled callback must be harmless even when the timer queue already dequeued it.
    s.timers[0](); expect(s.card()).toBeUndefined();
  });
  it('clears normal legacy final and blocks late activity/timer for the finished attempt', () => {
    const s = setup(); s.process('one'); s.timers[0](); s.final('one');
    expect(s.card()).toBeUndefined();
    s.process('one'); s.timers[0]();
    expect(s.timers).toHaveLength(1); expect(s.card()).toBeUndefined();
  });
  it('retains the failure explanation, without allowing late timers or delta to replace it', () => {
    const s = setup(); s.process('one'); s.timers[0]();
    s.final('one', '[p3394_gateway_error] unavailable');
    expect(s.card()?.dataset.reason).toBe('failed');
    s.process('one', 'delta'); s.timers[0]();
    expect(s.card()?.dataset.reason).toBe('failed');
  });
  it('does not let old delta/final/failure/timers clear or replace a newer turn card', () => {
    const s = setup(); s.process('old'); s.process('new'); s.timers[1]();
    const newest = s.card(); expect(newest?.dataset.turnId).toBe('new');
    s.process('old', 'delta'); s.final('old'); s.final('old', '[p3394_gateway_error] late'); s.timers[0]();
    expect(s.card()).toBe(newest);
  });
  it.each(['unloaded', 'canonical-only'])('keeps explicit legacy gateway failure reachable with an %s directory', directory => {
    const s = setup();
    s.sandbox._agentsCache = directory === 'unloaded' ? null
      : [{ agent_id: 'canonical-cli', name: 'Canonical CLI', runtime: { kind: 'cli', cli: 'codex' } }];
    expect(s.sandbox._isExternalGroupActor('old-external-id')).toBe(false);
    s.bus('cid-a', null, { type: 'message', turn_id: 'gateway-turn', turn_end: true,
      msg: { from: 'old-external-id', text: '[p3394_gateway_error] backend unavailable' } });
    expect(s.card()?.dataset).toMatchObject({ actorId: 'old-external-id', turnId: 'gateway-turn', reason: 'failed' });
    // Hydrating the directory afterwards must not revive this ended attempt.
    s.sandbox._agentsCache = [{ agent_id: 'old-external-id', runtime: { kind: 'cli' } }];
    s.sandbox._armSlowSwitch('cid-a', 'old-external-id', 'gateway-turn', 'Old CLI');
    expect(s.timers).toHaveLength(0);
  });
  it.each(['user', 'commander'])('never treats a %s gateway-looking message as an external failure', actor => {
    const s = setup();
    s.bus('cid-a', null, { type: 'message', turn_id: 'one', turn_end: true,
      msg: { from: actor, text: '[p3394_gateway_error] quoted text' } });
    expect(s.card()).toBeUndefined();
  });
  it('requires stable turn evidence for a legacy prefix failure', () => {
    const s = setup();
    s.bus('cid-a', null, { type: 'message', turn_end: true,
      msg: { from: 'external', text: '[p3394_gateway_error] no turn evidence' } });
    expect(s.card()).toBeUndefined();
  });
  it('keeps B ownership after its output through delayed A delta, finals and dequeued timers', () => {
    const s = setup(); s.process('A'); s.process('B'); s.timers[1]();
    expect(s.card()?.dataset.turnId).toBe('B');
    s.process('B', 'delta'); expect(s.card()).toBeUndefined();
    s.process('A', 'delta');
    s.final('A', '[p3394_gateway_error] late A failure');
    s.timers[0](); s.timers[1]();
    expect(s.card()).toBeUndefined();
    s.final('A'); expect(s.card()).toBeUndefined();
    // Output only clears the hint; same-turn subsequent process can re-arm.
    s.process('B'); expect(s.timers).toHaveLength(3);
    s.timers[0](); s.timers[1](); expect(s.card()).toBeUndefined();
    s.timers[2](); expect(s.card()?.dataset.turnId).toBe('B');
    s.final('A', '[p3394_gateway_error] another late A failure');
    expect(s.card()?.dataset.turnId).toBe('B');
    s.final('B'); expect(s.card()).toBeUndefined();
    s.process('B'); s.timers[2](); expect(s.timers).toHaveLength(3); expect(s.card()).toBeUndefined();
  });
  it('retains B ownership after output even when B finishes before any re-arm', () => {
    const s = setup(); s.process('A'); s.process('B'); s.process('B', 'delta');
    s.final('A', '[p3394_gateway_error] late A failure');
    expect(s.card()).toBeUndefined();
    s.final('B'); s.process('B'); s.timers[0](); s.timers[1]();
    expect(s.timers).toHaveLength(2); expect(s.card()).toBeUndefined();
  });
  it('keeps a genuine B failure after B output and suppresses late A and B callbacks', () => {
    const s = setup(); s.process('A'); s.process('B'); s.process('B', 'delta');
    s.final('B', '[p3394_gateway_error] current B failure');
    const failed = s.card(); expect(failed?.dataset).toMatchObject({ turnId: 'B', reason: 'failed' });
    s.final('A', '[p3394_gateway_error] late A failure'); s.process('A', 'delta'); s.process('B', 'delta');
    s.timers[0](); s.timers[1](); s.process('B');
    expect(s.timers).toHaveLength(2); expect(s.card()).toBe(failed);
  });
  it('clears a silent turn without affecting another actor or requiring a persisted final bubble', () => {
    const s = setup(); s.process('silent'); s.timers[0]();
    s.bus('cid-a', null, { type: 'turn_silent', actor: 'external', turn_id: 'silent' });
    expect(s.card()).toBeUndefined();
    s.process('silent'); expect(s.timers).toHaveLength(1);
  });
  it('uses stable legacy stream evidence and ignores uncorrelated request finals', () => {
    const s = setup(); s.process('one'); s.timers[0]();
    const msg = { dataset: { fromActor: 'external', turnId: 'one' } };
    s.sandbox._handleStreamEvent('cid-a', msg, { type: 'final', text: 'aggregate' }, { actorIdentity: true, slowSwitchScope: s.localScope() });
    expect(s.card()).toBeTruthy();
    s.sandbox._handleStreamEvent('cid-a', msg, { type: 'delta', text: 'hello' }, { slowSwitchScope: s.localScope() });
    expect(s.card()).toBeUndefined();
    s.process('one'); s.timers[1]();
    s.sandbox._handleStreamEvent('cid-a', msg, { type: 'final', text: 'done' }, { slowSwitchScope: s.localScope() });
    expect(s.card()).toBeUndefined();
    s.process('one'); expect(s.timers).toHaveLength(2);
  });
  it('retains a structured failure explanation on a delayed normal final', () => {
    const s = setup(); s.process('one'); s.timers[0]();
    s.chat('one', 'chat.turn.started', { actorId: 'external' });
    s.chat('one', 'chat.turn.completed', { status: 'failed', error: { message: 'offline' } });
    expect(s.card()?.dataset.reason).toBe('failed');
    s.final('one'); s.timers[0](); expect(s.card()?.dataset.reason).toBe('failed');
  });
  it('does not offer an external-agent switch for a native structured failure', () => {
    const s = setup();
    s.chat('native', 'chat.turn.started', { actorId: 'native-agent' });
    s.chat('native', 'chat.turn.completed', { status: 'failed', error: { message: 'native failure' } });
    expect(s.card()).toBeUndefined();
  });
  it.each(['failed', 'cancelled'])('uses a legacy %s terminal status without guessing from normal text', status => {
    const s = setup(); s.process('one'); s.timers[0]();
    s.bus('cid-a', null, { type: 'message', turn_id: 'one', turn_end: true,
      msg: { from: 'external', text: 'Execution stopped', terminal_status: status } });
    if (status === 'failed') expect(s.card()?.dataset.reason).toBe('failed');
    else expect(s.card()).toBeUndefined();
  });
  it('suppresses a timer when the persisted terminal already rendered', () => {
    const s = setup(); s.process('one'); s.terminals.add('one'); s.timers[0]();
    expect(s.card()).toBeUndefined();
  });
  it('uses chat turn identity from the started anchor when completed has no actorId', () => {
    const s = setup(); s.process('one'); s.timers[0]();
    s.chat('one', 'chat.turn.started', { actorId: 'external' });
    s.chat('one', 'chat.turn.completed', { status: 'completed' });
    expect(s.card()).toBeUndefined();
    s.process('one'); s.timers[0](); expect(s.card()).toBeUndefined();
    expect(s.timers).toHaveLength(1);
  });
  it('preserves newer watch on late chat completion and clears only matching text output', () => {
    const s = setup(); s.chat('old', 'chat.turn.started', { actorId: 'external' });
    s.process('new'); s.timers[0](); const newest = s.card();
    s.chat('old', 'chat.turn.completed', { status: 'completed' }); expect(s.card()).toBe(newest);
    s.chat('new', 'chat.turn.started', { actorId: 'external' });
    s.chat('new', 'chat.item', { kind: 'text', payload: { delta: 'hello' } });
    expect(s.card()).toBeUndefined();
  });
});


describe('W3b slow switch ownership', () => {
  it('passes exact failed message/Run/source identity into the card through the actual group event handler', () => {
    const s = setup();
    s.bus('cid-a', null, { type: 'message', turn_id: 'one', source_msg_id: 'original-a', turn_end: true,
      msg: { id: 'failed-a', from: 'external', turn_id: 'one', run_id: 'run-a', text: '[p3394_gateway_error] unavailable' } });
    expect(s.card()?.dataset).toMatchObject({ cid: 'cid-a', turnId: 'one' });
    expect(s.card()?._slowSwitchOwner).toMatchObject({ cid: 'cid-a', actorId: 'external', turnId: 'one', failureMsgId: 'failed-a', runId: 'run-a', sourceMsgId: 'original-a' });
  });
  it('retiring against the target navigation invalidates dequeued timers and late failure/process, even before currentCid assignment', () => {
    const s = setup(); s.process('one'); s.timers[0]();
    for (const fn of s.listeners.get('cogseed:view-changed') || []) fn({ detail: { view: 'new-chat', cid: undefined } });
    expect(s.card()).toBeUndefined();
    // Same CID is re-entered later; previously queued A activity is not new intent.
    s.sandbox.currentView = 'conversation';
    s.process('one'); s.final('one', '[p3394_gateway_error] late'); s.timers[0]();
    expect(s.card()).toBeUndefined();
    expect(s.timers).toHaveLength(1);
  });
  it('accepted runtime ActiveTurn binds the original source and a new same-CID turn retires A', () => {
    const s = setup(), g = s.sandbox;
    Object.assign(g, { _hasConversationRuntimeSnapshot: () => true, _conversationRuntimeIsActive: () => true,
      _runtimeSnapshotRevisions: new Map(), _latestRuntimeActive: new Map(), _latestInFlight: new Map(),
      _setConvWaitingApproval() {}, setGroupConversationBusy() {}, _updateConvSidebarBadge() {} });
    const fn = /function _applyConversationRuntimeSnapshot\([\s\S]*?^}/m.exec(source)![0];
    const realApply = vm.runInNewContext(`(${fn})`, g);
    const apply = (cid: string, data: any) => realApply(cid, data, s.localScope());
    apply('cid-a', { active_turns: [{ actor: 'external', turn_id: 'one', msg_id: 'original-a' }], in_flight: ['external'] });
    s.process('one'); s.timers[0]();
    expect(s.card()?._slowSwitchOwner?.sourceMsgId).toBe('original-a');
    apply('cid-a', { active_turns: [{ actor: 'external', turn_id: 'two', msg_id: 'original-b' }], in_flight: ['external'] });
    expect(s.card()).toBeUndefined();
    s.final('one', '[p3394_gateway_error] late A'); s.process('one'); s.timers[0]();
    expect(s.card()).toBeUndefined();
  });
});


describe('W3b runtime ownership revision', () => {
  it('A dequeued watch cannot render under account B; B same-tuple watch stays live before/after that callback', () => {
    const s = setup(); s.process('shared-turn'); const oldCallback = s.timers[0];
    s.sandbox._resetSlowSwitchLifecycle(); s.sandbox.currentUserId = 'account-b';
    s.process('shared-turn'); expect(s.timers).toHaveLength(2);
    oldCallback(); expect(s.card()).toBeUndefined();
    s.timers[1](); const b = s.card();
    expect(b?._slowSwitchOwner.userId).toBe('account-b');
    oldCallback(); expect(s.card()).toBe(b);
  });
  it('same-account reset retains retirement evidence against old watch callbacks/process/failure', () => {
    const s = setup(); s.process('shared-turn'); s.timers[0]();
    s.sandbox._resetSlowSwitchLifecycle();
    s.timers[0](); s.process('shared-turn'); s.final('shared-turn', '[p3394_gateway_error] late A');
    expect(s.card()).toBeUndefined(); expect(s.timers).toHaveLength(1);
  });
});
