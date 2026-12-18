import { describe, it, expect } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as vm from 'node:vm';

function escapeHtml(s: unknown) {
  return String(s ?? '').replace(/[&<>"]/g, (c) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
  }[c] || c));
}

function loadConversationRenderer() {
  const pendingConvs = new Map<string, any>();
  const groupBusyConvs = new Map<string, boolean>();
  const context: any = {
    console,
    setTimeout,
    clearTimeout,
    requestAnimationFrame: (fn: Function) => {
      setTimeout(fn, 0);
      return 1;
    },
    encodeURIComponent,
    URLSearchParams,
    Date,
    JSON,
    Map,
    Set,
    CSS: { escape: (s: string) => String(s).replace(/["\\]/g, '\\$&') },
    Array,
    String,
    Number,
    RegExp,
    currentCid: '',
    conversations: [],
    pendingConvs,
    conversationStopRequests: new Map(),
    unconfirmedConversationStops: new Set(),
    groupBusyConvs,
    isGroupConversationBusy: (cid: string) => groupBusyConvs.has(cid),
    isConvPending: (cid: string) => pendingConvs.has(cid) || groupBusyConvs.has(cid),
    // These globals belong to the reference renderer used by this fixture.
    setGroupConversationBusy: (cid: string, busy: boolean) => {
      if (busy) groupBusyConvs.set(cid, true);
      else groupBusyConvs.delete(cid);
    },
    startPolling: () => {},
    stopPolling: () => {},
    _dispatchNextQueued: () => {},
    createLogger: () => ({ warn() {}, info() {}, error() {}, debug() {} }),
    escapeHtml,
    t: (key: string, params: any = {}) => ({
      'agents.use_label': `Agent: ${params?.agent || ''}`,
      'skills.use_label': `Skill: ${params?.skill || ''}`,
      'chat.stream.compaction_tokens': `Context compressed: ${params?.before} -> ${params?.after} tokens`,
      'chat.stream.native_started': 'Task started',
      'chat.stream.native_completed': 'Task completed',
      'chat.stream.native_failed': 'Task failed',
      'chat.stream.native_cancelled': 'Task cancelled',
      'chat.stream.native_waiting_user': 'Waiting for confirmation',
      'chat.stream.native_recoverable': 'Task can be resumed',
      'chat.stream.native_updated': 'Task status updated',
      'chat.stream.runtime_total': `Total time ${params?.duration}`,
      'chat.stream.runtime_model': `model ${params?.duration}`,
      'chat.stream.runtime_tools': `tools ${params?.duration}`,
      'chat.stream.runtime_context': `context ${params?.duration}`,
      'chat.stream.runtime_retry': `retry wait ${params?.duration}`,
      'chat.stream.duration_s': `${params?.s}s`,
      'chat.stream.duration_ms': `${params?.m}m ${params?.s}s`,
      'chat.stream.duration_hms': `${params?.h}h ${params?.m}m ${params?.s}s`,
    }[key] || key),
    renderAvatarHtml: () => '',
    localStorage: {
      getItem: () => null,
      setItem() {},
      removeItem() {},
    },
    document: {
      readyState: 'loading',
      addEventListener() {},
      querySelector: () => null,
      querySelectorAll: () => [],
      getElementById: () => null,
    },
    window: {
      addEventListener() {},
      uiIconHtml: (name: string, className: string) => `<svg class="${escapeHtml(className)}" data-icon="${escapeHtml(name)}"></svg>`,
      ConversationRuntime: {},
    },
  };
  context.window.window = context.window;
  vm.createContext(context);
  const uiButtonSource = fs.readFileSync(path.join(__dirname, '../../src/renderer/modules/ui-button.js'), 'utf8');
  const uiFormSource = fs.readFileSync(path.join(__dirname, '../../src/renderer/modules/ui-form.js'), 'utf8');
  vm.runInContext(`${uiButtonSource}\n${uiFormSource}\nthis.uiButton = window.uiButton; this.uiIconButton = window.uiIconButton; this.uiInput = window.uiInput;`, context);
  const source = fs.readFileSync(path.join(__dirname, '../../src/renderer/modules/conversation.js'), 'utf8');
  vm.runInContext(source, context);
  return context;
}

describe('conversation renderer optional A2A dependency', () => {
  it('loads non-A2A harnesses without compose guards', () => {
    expect(() => loadConversationRenderer()).not.toThrow();
  });
});

describe('conversation create-agent inline gate', () => {
  it('hides while the current task is pending even without a scroll spacer', () => {
    const context = loadConversationRenderer();
    context.currentCid = 'c1';
    context.pendingConvs.set('c1', { loadingEl: null, aborted: false });

    const busy = context._isConvCreateAgentInlineRuntimeBusy('c1');

    expect(busy).toBe(true);
    expect(context._shouldShowConvCreateAgentInline(true, busy, false)).toBe(false);
  });

  it('also hides for group-runtime work that has no request controller', () => {
    const context = loadConversationRenderer();
    context.currentCid = 'c1';
    context.groupBusyConvs.set('c1', true);

    const busy = context._isConvCreateAgentInlineRuntimeBusy('c1');

    expect(busy).toBe(true);
    expect(context._shouldShowConvCreateAgentInline(true, busy, false)).toBe(false);
  });

  it('shows only for an idle user-only conversation', () => {
    const context = loadConversationRenderer();

    expect(context._shouldShowConvCreateAgentInline(true, false, false)).toBe(true);
    expect(context._shouldShowConvCreateAgentInline(true, false, true)).toBe(false);
    expect(context._shouldShowConvCreateAgentInline(false, false, false)).toBe(false);
  });
});

describe('new-chat attachment adoption', () => {
  it('keeps the complete draft and stops before send when attachment adoption fails', async () => {
    const context = loadConversationRenderer();
    context.performance = performance;
    const input = { value: 'draft with attachment' };
    const sendButton = { disabled: false };
    const draftItems = [{ name: 'evidence.pdf', status: 'ready' }];
    const views: any[] = [];
    const sends: any[] = [];
    const alerts: any[] = [];
    context.t = (key: string, params: any = {}) => `${key}:${params.reason || ''}`;
    context.document.getElementById = (id: string) => {
      if (id === 'new-chat-input') return input;
      if (id === 'new-chat-send-btn') return sendButton;
      if (id === 'chat-input') return { value: 'existing conversation draft' };
      return null;
    };
    context._ensureModelOrCliFallback = async () => true;
    context.transformWithChatUse = (value: string) => value;
    context.autoGrow = () => {};
    context.__draftItems = draftItems;
    vm.runInContext('_chatAttachSet(DRAFT_CID, __draftItems)', context);
    expect(context._chatAttachList('main_chat')).toEqual(draftItems);
    context.renderConversationList = () => {};
    context.uiAlert = async (message: any) => { alerts.push(message); };
    context.setView = (...args: any[]) => { views.push(args); };
    context._transferNewChatRecipientTo = () => {};
    context._renderRecipientChip = () => {};
    context._executionConfigForSend = () => null;
    context._composerMemberPayload = () => ({});
    context.sendInCurrentConversation = async (...args: any[]) => {
      sends.push(args);
      return { accepted: false };
    };
    const requests: string[] = [];
    context.apiFetch = async (url: string) => {
      requests.push(url);
      if (requests.length === 1) {
        return {
          json: async () => ({
            ok: true,
            conversation: {
              conversation_id: 'created-cid',
              title: 'New task',
              created_at: '2026-09-21T00:00:00.000Z',
              updated_at: '2026-09-21T00:00:00.000Z',
            },
          }),
        };
      }
      return { json: async () => ({ ok: false, error: 'disk unavailable' }) };
    };

    await context.handleNewChatSubmit();

    expect(alerts).toContain('chat.attach_adopt_failed:disk unavailable');
    expect(requests).toContain('/api/conversations/attachments/adopt');
    expect(input.value).toBe('draft with attachment');
    expect(context._chatAttachList('main_chat')).toEqual(draftItems);
    expect(views).toEqual([]);
    expect(sends).toEqual([]);
    expect(sendButton.disabled).toBe(false);
  });
});

describe('conversation history initial window', () => {
  it('uses ten-message cursor pages for initial and older history requests', () => {
    const context = loadConversationRenderer();
    context.conversations.push({ conversation_id: 'c1', project_id: 'p1' });

    expect(context._historyRequestUrl('c1')).toBe('/api/conversations/c1/history?limit=10&project_id=p1');
    expect(context._historyRequestUrl('c1', 999)).toBe('/api/conversations/c1/history?limit=10&before=999&project_id=p1');
    expect(context._historyRequestUrl('global')).toBe('/api/conversations/global/history?limit=10&project_id=');
  });

  it('recognizes a stale deleted-conversation result as recoverable', () => {
    const context = loadConversationRenderer();

    expect(context._isConversationMissingResponse({ ok: false, error: 'conversation not found' })).toBe(true);
    expect(context._isConversationMissingResponse({ ok: false, code: 'E_CONVERSATION_NOT_FOUND' })).toBe(true);
    expect(context._isConversationMissingResponse({ ok: false, error: 'database unavailable' })).toBe(false);
  });

  it('drops a missing current conversation and returns to the new-task view', async () => {
    const context = loadConversationRenderer();
    const views: string[] = [];
    context.currentCid = 'gone';
    context.conversations.push({ conversation_id: 'gone' }, { conversation_id: 'keep' });
    context.abortConvStream = () => {};
    context._forgetConvLocal = () => {};
    context.renderConversationList = () => {};
    context.setView = (view: string) => { views.push(view); context.currentCid = null; };
    context.loadConversations = async () => {};

    await context._recoverMissingConversation('gone');

    expect(context.conversations.map((item: any) => item.conversation_id)).toEqual(['keep']);
    expect(views).toEqual(['new-chat']);
  });
});

describe('conversation run observer cleanup', () => {
  it('defers cleanup only while the primary send stream still owns the turn', () => {
    const context = loadConversationRenderer();

    expect(context._observerShouldDeferCleanup('c1', true)).toBe(false);
    expect(context._observerShouldDeferCleanup('c1', false)).toBe(false);

    vm.runInContext('_convChatCtrls.set("c1", { abort() {} })', context);

    expect(context._observerShouldDeferCleanup('c1', true)).toBe(true);
    expect(context._observerShouldDeferCleanup('c1', false)).toBe(false);
  });
});

describe('conversation sticky scroll', () => {
  function fakeScrollEl() {
    const listeners: Record<string, Function[]> = {};
    return {
      scrollTop: 500,
      scrollHeight: 1200,
      clientHeight: 400,
      _stickyEnabled: true,
      _stickyUserPaused: false,
      style: {
        scrollBehavior: '',
        removeProperty(name: string) {
          if (name === 'scroll-behavior') this.scrollBehavior = '';
        },
      },
      addEventListener(type: string, fn: Function) {
        (listeners[type] ||= []).push(fn);
      },
      dispatch(type: string, event: any = {}) {
        for (const fn of listeners[type] || []) fn(event);
      },
    } as any;
  }

  it('does not force bottom while the user scrolls up during streaming', () => {
    const context = loadConversationRenderer();
    const el = fakeScrollEl();

    context._bindStickToBottom(el);
    el.dispatch('wheel', { deltaY: -120 });
    context._stickBottomIfPinned(el);

    expect(el._stickyEnabled).toBe(false);
    expect(el._stickyUserPaused).toBe(true);
    expect(el.scrollTop).toBe(500);
  });

  it('releases the send-time scroll pin on a downward wheel gesture', () => {
    const context = loadConversationRenderer();
    const el = fakeScrollEl();
    const spacer = {
      removed: false,
      remove() { this.removed = true; },
    };
    el._scrollPinActive = true;
    el.scrollTop = 800; // currently at the artificial spacer's bottom edge
    el.querySelector = (selector: string) => (
      selector === ':scope > .chat-scroll-spacer' && !spacer.removed ? spacer : null
    );

    context._bindStickToBottom(el);
    el.dispatch('wheel', { deltaY: 120 });

    expect(spacer.removed).toBe(true);
    expect(el._scrollPinActive).toBe(false);
    expect(el._stickyEnabled).toBe(false);
    expect(el._stickyUserPaused).toBe(true);
  });

  it('releases the send-time scroll pin on a touch scroll gesture', () => {
    const context = loadConversationRenderer();
    const el = fakeScrollEl();
    const spacer = {
      removed: false,
      remove() { this.removed = true; },
    };
    el._scrollPinActive = true;
    el.querySelector = (selector: string) => (
      selector === ':scope > .chat-scroll-spacer' && !spacer.removed ? spacer : null
    );

    context._bindStickToBottom(el);
    el.dispatch('touchmove');

    expect(spacer.removed).toBe(true);
    expect(el._scrollPinActive).toBe(false);
    expect(el._stickyEnabled).toBe(false);
    expect(el._stickyUserPaused).toBe(true);
  });

  it('resumes bottom-follow after the user returns to the bottom', () => {
    const context = loadConversationRenderer();
    const el = fakeScrollEl();

    context._bindStickToBottom(el);
    el.dispatch('wheel', { deltaY: -120 });
    el.scrollTop = 800;
    el.dispatch('scroll');
    context._stickBottomIfPinned(el);

    expect(el._stickyEnabled).toBe(true);
    expect(el._stickyUserPaused).toBe(false);
    expect(el.scrollTop).toBe(1200);
  });

  it('treats scrollbar drag away from bottom as a manual pause', () => {
    const context = loadConversationRenderer();
    const el = fakeScrollEl();

    context._bindStickToBottom(el);
    el.scrollTop = 300;
    el.dispatch('scroll');
    context._stickBottomIfPinned(el);

    expect(el._stickyEnabled).toBe(false);
    expect(el._stickyUserPaused).toBe(true);
    expect(el.scrollTop).toBe(300);
  });

  it('leaves outer scroll alone while scroll-pin spacer is active', () => {
    const context = loadConversationRenderer();
    const el = fakeScrollEl();
    const spacer = { style: { height: '180px' } };
    let refreshed = false;

    el._scrollPinActive = true;
    el.querySelector = (selector: string) => (
      selector === ':scope > .chat-scroll-spacer' ? spacer : null
    );
    context._setChatScrollOffset = () => { refreshed = true; };

    context._stickBottomIfPinned(el);

    expect(refreshed).toBe(false);
    expect(el.scrollTop).toBe(500);
  });

  it('uses generic sticky scrolling for chat history', () => {
    const context = loadConversationRenderer();
    const el = fakeScrollEl();
    el.id = 'chat-history';

    context._stickBottomIfPinned(el);

    expect(el.scrollTop).toBe(1200);
  });

  it('preserves scroll position during background history reconcile', () => {
    const context = loadConversationRenderer();
    const el = fakeScrollEl();
    el.scrollTop = 240;

    context._restoreHistoryReloadScroll(el, { top: 240, bottom: 560, nearBottom: false });

    expect(el.scrollTop).toBe(240);
    expect(el._stickyEnabled).toBe(false);
    expect(el._stickyUserPaused).toBe(true);
  });

  it('keeps the user anchored to bottom across history reconcile relayout', async () => {
    const context = loadConversationRenderer();
    const el = fakeScrollEl();
    el.scrollTop = 800;
    const snapshot = context._captureHistoryReloadScroll(el);

    el.scrollHeight = 400;
    context._restoreHistoryReloadScroll(el, snapshot);
    expect(el.scrollTop).toBe(0);

    el.scrollHeight = 1800;
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(el.scrollTop).toBe(1400);
    expect(el._stickyEnabled).toBe(true);
    expect(el._stickyUserPaused).toBe(false);
  });

  it('still jumps to bottom when opening conversation history explicitly', () => {
    const context = loadConversationRenderer();
    const el = fakeScrollEl();
    el.scrollTop = 0;

    context._scrollToBottomNoAnim(el);

    expect(el.scrollTop).toBe(1200);
    expect(el._stickyEnabled).toBe(true);
    expect(el._stickyUserPaused).toBe(false);
  });

  it('does not force bottom when a streaming reply finalizes', () => {
    const context = loadConversationRenderer();
    context._attachAssistantActions = () => {};
    const parent = fakeScrollEl();
    context.renderMarkdownFull = (text: string) => escapeHtml(text);
    context._stripSurvivingStructuralBlocks = (text: string) => text;
    const finalEl = {
      style: { display: 'none' },
      innerHTML: '',
      querySelector: () => null,
    } as any;
    const msg = {
      dataset: { streamBuf: 'partial' },
      parentElement: parent,
      querySelector(selector: string) {
        if (selector === '[data-role="final"]') return finalEl;
        return null;
      },
    } as any;

    context._streamingSetFinal(msg, 'done', { archive: false });

    expect(parent.scrollTop).toBe(500);
    expect(finalEl.style.display).toBe('');
    expect(msg.dataset.finalText).toBe('done');
  });

  it('waits for offscreen math before painting a finalized streaming reply', async () => {
    const context = loadConversationRenderer();
    context._attachAssistantActions = () => {};
    context.renderMarkdownFull = (text: string) => escapeHtml(text);
    context._stripSurvivingStructuralBlocks = (text: string) => text;
    context.typesetMathHtml = async (html: string) => html.replace(
      '\\(y=2x+b\\)',
      '<mjx-container>y=2x+b</mjx-container>',
    );
    const finalEl = {
      style: { display: '' },
      innerHTML: '<div class="markdown-body">old</div>',
      isConnected: true,
      querySelector: (selector: string) => (
        selector === '.markdown-body' ? {} : null
      ),
    } as any;
    const msg = {
      dataset: {
        streamDisplay: '公式 \\(y=2x+b\\)',
        streamBuf: '公式 \\(y=2x+b\\)',
      },
      parentElement: fakeScrollEl(),
      _streamMathTimer: setTimeout(() => {}, 1000),
      querySelector(selector: string) {
        if (selector === '[data-role="final"]') return finalEl;
        return null;
      },
    } as any;

    context._streamingSetFinal(msg, '公式 \\(y=2x+b\\)', { archive: false });

    expect(finalEl.innerHTML).toContain('old');
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(finalEl.innerHTML).toContain('<mjx-container>y=2x+b</mjx-container>');
    expect(msg._streamMathTimer).toBeNull();
  });
});

describe('conversation history reconcile', () => {
  it('matches a live rendered reply by signature before forcing a reload', () => {
    const context = loadConversationRenderer();
    const gm = {
      id: 'm-final',
      from: 'commander',
      text: 'Finished answer',
      ts: '2026-06-28T11:20:00.000Z',
    };
    const el: any = { dataset: {} };
    context._stampRenderedGroupMessage(el, gm);
    const container = {
      querySelector(selector: string) {
        if (selector.includes('data-msg-id')) return null;
        if (selector.includes('data-group-msg-sig')) return el;
        return null;
      },
    };

    const found = context._findRenderedMessageForHistoryRecord(container, gm);

    expect(found).toBe(el);
    expect(el.dataset.msgId).toBe('m-final');
  });

  it('repositions an optimistic queued user bubble when its persisted timestamp arrives', () => {
    const context = loadConversationRenderer();
    context.currentCid = 'c1';

    function makeMsg(className: string, dataset: Record<string, string>) {
      const el: any = {
        className,
        dataset: { ...dataset },
        parentElement: null,
        matches(selector: string) {
          return selector === '.chat-message[data-ts]'
            && this.className.includes('chat-message')
            && this.dataset.ts != null;
        },
      };
      Object.defineProperty(el, 'previousElementSibling', {
        get() {
          if (!this.parentElement) return null;
          const idx = this.parentElement.children.indexOf(this);
          return idx > 0 ? this.parentElement.children[idx - 1] : null;
        },
      });
      Object.defineProperty(el, 'nextElementSibling', {
        get() {
          if (!this.parentElement) return null;
          const idx = this.parentElement.children.indexOf(this);
          return idx >= 0 && idx < this.parentElement.children.length - 1
            ? this.parentElement.children[idx + 1]
            : null;
        },
      });
      return el;
    }

    const user = makeMsg('chat-message user', { convPair: '1', ts: '900' });
    const assistant = makeMsg('chat-message assistant', { msgId: 'a1', ts: '1000' });
    const container: any = {
      children: [user, assistant],
      querySelector(selector: string) {
        if (selector.includes('data-msg-id')) {
          const id = selector.match(/data-msg-id="([^"]+)"/)?.[1];
          return this.children.find((el: any) => el.dataset.msgId === id) || null;
        }
        if (selector === ':scope > .chat-scroll-spacer') return null;
        return null;
      },
      querySelectorAll(selector: string) {
        if (selector === '.chat-message.user[data-conv-pair]:not([data-msg-id])') {
          return this.children.filter((el: any) => el.className.includes('user') && !!el.dataset.convPair && !el.dataset.msgId);
        }
        if (selector === '.chat-message.user:not([data-msg-id])') {
          return this.children.filter((el: any) => el.className.includes('user') && !el.dataset.msgId);
        }
        if (selector === ':scope > .chat-message[data-ts]') {
          return this.children.filter((el: any) => el.dataset.ts != null);
        }
        return [];
      },
      removeChild(el: any) {
        const idx = this.children.indexOf(el);
        if (idx >= 0) this.children.splice(idx, 1);
        el.parentElement = null;
      },
      insertBefore(el: any, ref: any) {
        const oldIdx = this.children.indexOf(el);
        if (oldIdx >= 0) this.children.splice(oldIdx, 1);
        const refIdx = this.children.indexOf(ref);
        this.children.splice(refIdx >= 0 ? refIdx : this.children.length, 0, el);
        el.parentElement = this;
      },
      appendChild(el: any) {
        const oldIdx = this.children.indexOf(el);
        if (oldIdx >= 0) this.children.splice(oldIdx, 1);
        this.children.push(el);
        el.parentElement = this;
      },
    };
    user.parentElement = container;
    assistant.parentElement = container;
    context.document.getElementById = (id: string) => (id === 'chat-history' ? container : null);

    const claimed = context._claimPersistedUserMessage('c1', {
      id: 'u1',
      from: 'user',
      text: 'queued follow-up',
      ts: 1100,
    });

    expect(claimed).toBe(true);
    expect(container.children).toEqual([assistant, user]);
    expect(user.dataset.msgId).toBe('u1');
    expect(user.dataset.fromActor).toBe('user');
    expect(user.dataset.ts).toBe('1100');
  });
});

describe('conversation streaming math detection', () => {
  it('reuses decoded inline image nodes across streaming markdown repaints', () => {
    const context = loadConversationRenderer();
    const src = 'chat-media://local/Users/test/preview.png';
    const existingImage = {
      getAttribute(name: string) { return name === 'src' ? src : ''; },
    };
    const existingShell = {
      className: 'chat-image-shell chat-md-img-shell is-loaded',
      querySelector(selector: string) {
        if (selector === 'img.chat-md-img[src]') return existingImage;
        return null;
      },
    };
    const freshImage = {
      getAttribute(name: string) { return name === 'src' ? src : ''; },
    };
    let replacement: unknown = null;
    const freshShell = {
      className: 'chat-image-shell chat-md-img-shell is-loading',
      replaceWith(node: unknown) { replacement = node; },
      querySelector(selector: string) {
        if (selector === 'img.chat-md-img[src]') return freshImage;
        return null;
      },
    };
    const freshRoot = {
      querySelectorAll(selector: string) {
        if (selector === '.chat-md-img-shell') return [freshShell];
        if (selector === '.chat-md-video-shell' || selector === '.chat-md-audio-card') return [];
        return [];
      },
    };
    const stable = new Map([[context._streamingStableMediaKey('image', src), [existingShell]]]);

    context._streamingRestoreStableMedia(freshRoot, stable);

    expect(replacement).toBe(existingShell);
    expect(existingShell.className).toContain('is-loaded');
    expect(existingShell.className).not.toContain('is-loading');
  });

  it('reuses standalone dashboard and raw HTML media nodes', () => {
    const context = loadConversationRenderer();
    const src = 'https://example.test/dashboard-preview.png';
    const existingImage = {
      tagName: 'IMG',
      attributes: [],
      getAttribute(name: string) { return name === 'src' ? src : ''; },
      closest() { return null; },
    };
    let replacement: unknown = null;
    const freshImage = {
      tagName: 'IMG',
      attributes: [],
      getAttribute(name: string) { return name === 'src' ? src : ''; },
      closest() { return null; },
      replaceWith(node: unknown) { replacement = node; },
    };
    const freshRoot = {
      querySelectorAll(selector: string) {
        if (selector === 'img[src], video[src], audio[src]') return [freshImage];
        return [];
      },
    };
    const stable = new Map([[context._streamingStableMediaKey('image-node', src), [existingImage]]]);

    context._streamingRestoreStableMedia(freshRoot, stable);

    expect(replacement).toBe(existingImage);
  });

  it('reuses inline video nodes across streaming markdown repaints', () => {
    const context = loadConversationRenderer();
    const src = 'chat-media://local/Users/test/clip.mp4';
    const existingVideo = {
      getAttribute(name: string) { return name === 'src' ? src : ''; },
    };
    const existingShell = {
      querySelector(selector: string) {
        if (selector === 'video.chat-md-video[src]') return existingVideo;
        if (selector === 'video.chat-md-video[src], audio.chat-md-audio[src]') return existingVideo;
        return null;
      },
    };
    const freshVideo = {
      getAttribute(name: string) { return name === 'src' ? src : ''; },
    };
    let replacement: unknown = null;
    const freshShell = {
      replaceWith(node: unknown) { replacement = node; },
      querySelector(selector: string) {
        if (selector === 'video.chat-md-video[src]') return freshVideo;
        if (selector === 'video.chat-md-video[src], audio.chat-md-audio[src]') return freshVideo;
        return null;
      },
    };
    const freshRoot = {
      querySelectorAll(selector: string) {
        if (selector === '.chat-md-img-shell') return [];
        if (selector === '.chat-md-video-shell') return [freshShell];
        if (selector === '.chat-md-audio-card') return [];
        return [];
      },
    };
    const stable = new Map([[context._streamingStableMediaKey('video', src), [existingShell]]]);

    context._streamingRestoreStableMedia(freshRoot, stable);

    expect(replacement).toBe(existingShell);
  });

  it('detects closed inline and display math while streaming', () => {
    const context = loadConversationRenderer();

    const sig = context._streamMathSignatureForText([
      'inline $E=mc^2$',
      'display:',
      '$$',
      '\\int_0^1 x^2 dx',
      '$$',
      'latex native \\(a+b\\) and \\[c=d\\]',
    ].join('\n'));

    expect(sig).toContain('$E=mc^2$');
    expect(sig).toContain('$$\n\\int_0^1 x^2 dx\n$$');
    expect(sig).toContain('\\(a+b\\)');
    expect(sig).toContain('\\[c=d\\]');
  });

  it('ignores incomplete math, currency, and code examples', () => {
    const context = loadConversationRenderer();

    const sig = context._streamMathSignatureForText([
      'still typing $E=mc',
      'cost is $50 / $100',
      '`$x+y$`',
      '```md',
      '$$hidden$$',
      '```',
    ].join('\n'));

    expect(sig).toBe('');
  });

  it('paints non-math streaming markdown immediately without MathJax', () => {
    const context = loadConversationRenderer();
    let calls = 0;
    context.renderMarkdownFull = (text: string) => `<p>${escapeHtml(text)}</p>`;
    context.typesetMathHtml = async (html: string) => {
      calls += 1;
      return html;
    };
    const finalEl = { innerHTML: '', isConnected: true };
    const msg = { dataset: {}, parentElement: null };

    context._paintStreamingFinalMarkdown(msg, finalEl, 'plain text');

    expect(calls).toBe(0);
    expect(finalEl.innerHTML).toContain('<p>plain text</p>');
    expect(msg.dataset.streamPaintedDisplay).toBe('plain text');
  });

  it('does not paint raw TeX while streaming math is typeset offscreen', async () => {
    const context = loadConversationRenderer();
    context.renderMarkdownFull = (text: string) => escapeHtml(text);
    context.typesetMathHtml = async (html: string) => html.replace(
      '\\(y=2x+b\\)',
      '<mjx-container>y=2x+b</mjx-container>',
    );
    const finalEl = { innerHTML: '<div>previous</div>', isConnected: true };
    const msg = { dataset: {}, parentElement: null };

    context._paintStreamingFinalMarkdown(msg, finalEl, '公式 \\(y=2x+b\\)');

    expect(finalEl.innerHTML).toBe('<div>previous</div>');
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(finalEl.innerHTML).toContain('<mjx-container>y=2x+b</mjx-container>');
    expect(finalEl.innerHTML).not.toContain('\\(y=2x+b\\)');
  });

  it('drops stale offscreen math paints when newer stream content arrives', async () => {
    const context = loadConversationRenderer();
    context.renderMarkdownFull = (text: string) => escapeHtml(text);
    const pending: Array<(value: string) => void> = [];
    context.typesetMathHtml = (html: string) => new Promise((resolve) => {
      pending.push((value: string) => resolve(value || html));
    });
    const finalEl = { innerHTML: '<div>previous</div>', isConnected: true };
    const msg = { dataset: {}, parentElement: null };

    context._paintStreamingFinalMarkdown(msg, finalEl, '旧公式 \\(a+b\\)');
    await new Promise((resolve) => setTimeout(resolve, 60));
    context._paintStreamingFinalMarkdown(msg, finalEl, '新公式 \\(c+d\\)');

    pending[0]('<mjx-container>old</mjx-container>');
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(finalEl.innerHTML).toBe('<div>previous</div>');

    await new Promise((resolve) => setTimeout(resolve, 60));
    pending[1]('<mjx-container>new</mjx-container>');
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(finalEl.innerHTML).toBe('<mjx-container>new</mjx-container>');
    expect(msg.dataset.streamPaintedDisplay).toBe('新公式 \\(c+d\\)');
  });

  it('coalesces streaming math paints to the latest text', async () => {
    const context = loadConversationRenderer();
    let calls = 0;
    context.renderMarkdownFull = (text: string) => escapeHtml(text);
    context.typesetMathHtml = async (html: string) => {
      calls += 1;
      return html.replace(/\\\((.*?)\\\)/g, '<mjx-container>$1</mjx-container>');
    };
    const finalEl = { innerHTML: '<div>previous</div>', isConnected: true };
    const msg = { dataset: {}, parentElement: null };

    context._paintStreamingFinalMarkdown(msg, finalEl, '\\(a+b\\)');
    context._paintStreamingFinalMarkdown(msg, finalEl, '\\(a+b\\) 和 \\(c+d\\)');

    expect(calls).toBe(0);
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(calls).toBe(1);
    expect(finalEl.innerHTML).toContain('<mjx-container>a+b</mjx-container>');
    expect(finalEl.innerHTML).toContain('<mjx-container>c+d</mjx-container>');
  });
});

describe('conversation process read_file resource labels', () => {
  it('formats read_file(agent.json) with the agent display name from event metadata', () => {
    const context = loadConversationRenderer();

    const line = context._formatEventLine({
      stream: 'tool',
      data: {
        phase: 'start',
        name: 'read_file',
        arguments: { path: '/tmp/agents/4430ca181349/agent.json' },
        agent_id: '4430ca181349',
        agent_name: '学习路径设计师',
      },
    });

    expect(line).toContain('read_file');
    expect(line).toContain('Agent: 学习路径设计师 · agent.json');
    expect(line).not.toContain('4430ca181349/agent.json');
  });

  it('falls back to _agentsCache when old events only carry an agent.json path', () => {
    const context = loadConversationRenderer();
    context._agentsCache = [{ agent_id: '4430ca181349', name: '学习路径设计师' }];

    const line = context._formatEventLine({
      stream: 'tool',
      data: {
        phase: 'start',
        name: 'read_file',
        arguments: {
          path: '/Users/test/.cogseed/data/u1/local/marketplace/agents/4430ca181349/agent.json',
        },
      },
    });

    expect(line).toContain('Agent: 学习路径设计师 · agent.json');
  });

  it('simplifies hidden system skill paths in legacy start events', () => {
    const context = loadConversationRenderer();
    const line = context._formatEventLine({
      stream: 'tool',
      data: {
        phase: 'start',
        name: 'read_file',
        arguments: {
          path: '/Users/user/.cogseed/data/u1/local/system/skills/agent-creator/SKILL.md',
        },
      },
    });

    expect(line).toContain('Skill: agent-creator · SKILL.md');
    expect(line).not.toContain('/Users/user/.cogseed');
  });

  it('uses system skill metadata instead of a persisted-output marker on completion', () => {
    const context = loadConversationRenderer();
    const line = context._formatEventLine({
      stream: 'tool',
      data: {
        phase: 'end',
        name: 'read_file',
        skill_id: 'agent-creator',
        skill_name: 'agent-creator',
        skill_system: 'system',
        skill_file: 'SKILL.md',
        result_preview: '<persisted-output ref="read_file.deadbeef" tool="read_file" size="41420">',
      },
    });

    expect(line).toContain('Skill: agent-creator · SKILL.md');
    expect(line).not.toContain('persisted-output');
  });

  it('simplifies platform agent-private skill paths in legacy events', () => {
    const context = loadConversationRenderer();
    const line = context._formatEventLine({
      stream: 'tool',
      data: {
        phase: 'start',
        name: 'read_file',
        arguments: {
          path: '/Users/user/.cogseed/data/u1/local/marketplace/agents/222222222222/skills/stage-plan/SKILL.md',
        },
      },
    });

    expect(line).toContain('Skill: stage-plan · SKILL.md');
    expect(line).not.toContain('222222222222/skills');
  });
});

describe('native process lifecycle formatting', () => {
  it.each(['failed', 'waiting_user', 'cancelled', 'recoverable', 'completed'])('admits a distinct native %s event after start and still rejects its duplicate', status => {
    const c = loadConversationRenderer();
    const event = (kind: string) => ({ type: 'process', actor: 'native-assistant', turn_id: 'native-turn',
      data: { type: 'event', event: { stream: 'runtime', data: { kind } } } });
    const started = event('task.started');
    const terminal = event(`task.${status}`);
    const before = JSON.stringify([started, terminal]);
    expect(c._rememberGroupEventIfDuplicate('native-cid', started)).toBe(false);
    expect(c._rememberGroupEventIfDuplicate('native-cid', terminal)).toBe(false);
    expect(c._rememberGroupEventIfDuplicate('native-cid', terminal)).toBe(true);
    expect(JSON.stringify([started, terminal])).toBe(before);
  });
  it.each(['started', 'completed', 'failed', 'cancelled', 'waiting_user', 'recoverable'])('localizes canonical and legacy native lifecycle: %s', (status) => {
    const c = loadConversationRenderer();
    const canonical = c._formatEventLine({ stream: 'runtime', data: { kind: `task.${status}`, error: 'real failure' } });
    const legacy = c._formatEventLine({ stream: `task.${status}`, data: { kind: 'task.completed', error: 'real failure' } });
    expect(canonical).toBe(legacy);
    expect(canonical).toContain(status === 'waiting_user' ? 'Waiting for confirmation' : status === 'recoverable' ? 'Task can be resumed' : `Task ${status}`);
    expect(canonical).not.toMatch(/task\.|[{}]/);
    if (status === 'failed') expect(canonical).toContain('real failure');
  });
  it('uses neutral native unknown labels while preserving ordinary unknown events and CLI details', () => {
    const c = loadConversationRenderer();
    expect(c._formatEventLine({ stream: 'runtime', data: { kind: 'task.future', secret: 'hidden' } })).toBe('Task status updated');
    expect(c._formatEventLine({ stream: 'task.future', data: { secret: 'hidden' } })).toBe('Task status updated');
    expect(c._formatEventLine({ stream: 'ordinary', data: { text: 'keep progress' } })).toContain('keep progress');
    expect(c._formatEventLine({ stream: 'cli', data: { type: 'status', status: 'running', cli: 'codex' } })).toBeTruthy();
  });
});

describe('conversation process metadata formatting', () => {
  it('formats compaction and total runtime events for the process pane', () => {
    const context = loadConversationRenderer();

    const compaction = context._formatEventLine({
      stream: 'compaction',
      data: { tokensBefore: 20000, tokensAfter: 3000 },
    });
    const runtime = context._formatEventLine({
      stream: 'runtime',
      data: { duration_ms: 65_000 },
    });
    const runtimeStarted = context._formatEventLine({
      stream: 'runtime',
      data: { kind: 'task.started' },
    });
    const runtimeRetrying = context._formatEventLine({
      stream: 'runtime',
      data: { phase: 'retrying', attempt: 2 },
    });
    const runtimeWithBreakdown = context._formatEventLine({
      stream: 'runtime',
      data: {
        duration_ms: 65_000,
        provider_ms: 40_000,
        tool_ms: 5_000,
        compaction_ms: 15_000,
        retry_wait_ms: 5_000,
      },
    });
    const tool = context._formatEventLine({
      stream: 'tool',
      data: { phase: 'end', name: 'manage_execution_plan', duration_ms: 17 },
    });

    expect(compaction).toBe('Context compressed: 20000 -> 3000 tokens');
    expect(runtimeStarted).toBe('Task started');
    expect(runtimeRetrying).toBeNull();
    expect(runtime).toBe('Total time 1m 5s');
    expect(runtimeWithBreakdown)
      .toBe('Total time 1m 5s · model 40s · tools 5s · context 15s · retry wait 5s');
    expect(tool).toContain('manage_execution_plan');
    expect(tool).toContain('17ms');
    expect(context._processSummaryRuntimeFromItems([
      { type: 'progress', text: 'Context compressed', event: { stream: 'compaction', data: {} } },
      { type: 'progress', text: 'Total time 1m 5s', event: { stream: 'runtime', data: { duration_ms: 65_000 } } },
    ])).toBe('1m 5s');
    expect(context._processSummaryRuntimeFromItems([
      { type: 'event', event: { stream: 'runtime', data: { durationMs: 1_234 } } },
    ])).toBe('1s');
    expect(context._processSummaryRuntimeFromItems([
      { type: 'progress', text: 'Context compressed', event: { stream: 'compaction', data: {} } },
    ])).toBe('');
    expect(context._processSummaryRuntimeFromItems([
      { type: 'event', event: { stream: 'runtime', data: { kind: 'task.started' } } },
      { type: 'event', event: { stream: 'runtime', data: { duration_ms: -1 } } },
    ])).toBe('');
    expect(context._eventProcessKind({ stream: 'context', data: {} }, 'Context prepared')).toBe('context');
    expect(context._eventProcessKind({ stream: 'compaction', data: {} }, compaction)).toBe('context');
    expect(context._eventProcessKind({ stream: 'runtime', data: {} }, runtime)).toBe('bound');
  });
});

describe('conversation auto recipient', () => {
  it('mirrors the server conversation floor into the input recipient', async () => {
    const context = loadConversationRenderer();
    vm.runInContext(`
      currentCid = "c1";
      _groupMembersCache.set("c1", [
        { kind: "agent", id: "a1", name: "交互老师" },
      ]);
      _serverFloorByCid.set("c1", "a1");
    `, context);

    await vm.runInContext('_evaluateAutoRecipient("c1")', context);

    expect(context.getChatRecipient('conversation'))
      .toMatchObject({ id: 'a1', name: '交互老师' });
  });

  it('does not infer a recipient from in-flight actors when the server floor is empty', async () => {
    const context = loadConversationRenderer();
    vm.runInContext(`
      currentCid = "c1";
      _groupMembersCache.set("c1", [
        { kind: "agent", id: "a1", name: "交互老师" },
      ]);
      _latestInFlight.set("c1", ["a1"]);
      _serverFloorByCid.set("c1", "");
    `, context);

    await vm.runInContext('_evaluateAutoRecipient("c1")', context);

    expect(context.getChatRecipient('conversation'))
      .toMatchObject({ kind: 'commander' });
  });

  it('clears the auto recipient when the server floor clears', async () => {
    const context = loadConversationRenderer();
    vm.runInContext(`
      currentCid = "c1";
      _groupMembersCache.set("c1", [
        { kind: "agent", id: "a1", name: "交互老师" },
      ]);
      _serverFloorByCid.set("c1", "a1");
    `, context);
    await vm.runInContext('_evaluateAutoRecipient("c1")', context);
    expect(context.getChatRecipient('conversation'))
      .toMatchObject({ id: 'a1', name: '交互老师' });

    vm.runInContext('_serverFloorByCid.set("c1", "")', context);
    await vm.runInContext('_evaluateAutoRecipient("c1")', context);

    expect(context.getChatRecipient('conversation'))
      .toMatchObject({ kind: 'commander' });
  });

  it('suppresses the floor and prefixes @commander when the user explicitly returns to commander', async () => {
    const context = loadConversationRenderer();
    vm.runInContext(`
      currentCid = "c1";
      _groupMembersCache.set("c1", [
        { kind: "agent", id: "a1", name: "交互老师" },
      ]);
      _serverFloorByCid.set("c1", "a1");
    `, context);
    await vm.runInContext('_evaluateAutoRecipient("c1")', context);
    expect(context.getChatRecipient('conversation'))
      .toMatchObject({ id: 'a1', name: '交互老师' });

    context.setChatRecipient('conversation', { kind: 'commander' });
    await vm.runInContext('_evaluateAutoRecipient("c1")', context);

    expect(context.getChatRecipient('conversation'))
      .toMatchObject({ kind: 'commander' });
    expect(context.applyRecipientPrefix('先回到你这里', 'conversation'))
      .toBe('@commander 先回到你这里');
  });

  it('keeps visible text unchanged and routes from the send-time recipient snapshot', () => {
    const context = loadConversationRenderer();
    context._agentsCache = [
      { agent_id: 'a1', name: 'FamilyTutor' },
      { agent_id: 'a2', name: 'OtherTutor' },
    ];
    vm.runInContext(`
      currentCid = "c1";
      setChatRecipient("conversation", { kind: "agent", id: "a1", name: "FamilyTutor" });
      __snap = _takeRecipientSnapshotForSend("conversation");
      setChatRecipient("conversation", { kind: "agent", id: "a2", name: "OtherTutor" });
    `, context);

    expect(context.applyRecipientPrefix('继续', 'conversation', { recipientSnapshot: context.__snap }))
      .toBe('继续');
    expect(context._recipientRoutingFields(context.__snap)).toMatchObject({
      recipient_agent_id: 'a1',
      recipient_origin: 'user_selection',
    });
  });

  it('stores the commander floor reset in the send-time snapshot', () => {
    const context = loadConversationRenderer();
    vm.runInContext(`
      currentCid = "c1";
      _serverFloorByCid.set("c1", "a1");
      setChatRecipient("conversation", { kind: "commander" });
      __snap = _takeRecipientSnapshotForSend("conversation");
      __stillPending = _pendingFloorResetByCid.has("c1");
    `, context);

    expect(context.__snap).toMatchObject({ kind: 'commander', resetFloor: true });
    expect(context.__stillPending).toBe(false);
    expect(context.applyRecipientPrefix('回来', 'conversation', { recipientSnapshot: context.__snap }))
      .toBe('回来');
    expect(context._recipientRoutingFields(context.__snap)).toEqual({
      recipient_agent_id: 'commander',
      recipient_origin: 'user_selection',
    });
  });

  it('drains queued messages with the enqueue-time recipient snapshot', () => {
    const context = loadConversationRenderer();
    context.messageQueues = new Map();
    context._QUEUE_KEY = (cid: string) => `queue_${cid}`;
    context._DRAFT_KEY = (cid: string) => `draft_${cid}`;
    context._agentsCache = [
      { agent_id: 'a1', name: 'FamilyTutor' },
      { agent_id: 'a2', name: 'OtherTutor' },
    ];
    const queueSource = fs.readFileSync(path.join(__dirname, '../../src/renderer/modules/queue-draft.js'), 'utf8');
    vm.runInContext(queueSource, context);
    vm.runInContext(`
      currentCid = "c1";
      __sent = [];
      sendInCurrentConversation = (content, extra) => { __sent.push({ content, extra }); };
      setChatRecipient("conversation", { kind: "agent", id: "a1", name: "FamilyTutor" });
      enqueueMessage("c1", "还有吗？", null, {
        recipient: _takeRecipientSnapshotForSend("conversation"),
      });
      setChatRecipient("conversation", { kind: "agent", id: "a2", name: "OtherTutor" });
      _dispatchNextQueued("c1");
    `, context);

    expect(context.__sent).toEqual([{
      content: '还有吗？',
      extra: {
        recipient_agent_id: 'a1',
        recipient_origin: 'user_selection',
        submit_request_id: expect.stringMatching(/^req_/),
      },
    }]);
  });

  it('routes queued messages only from structured identities, never visible @ text', async () => {
    const context = loadConversationRenderer();
    context.messageQueues = new Map();
    context._QUEUE_KEY = (cid: string) => `queue_${cid}`;
    context._DRAFT_KEY = (cid: string) => `draft_${cid}`;
    context._agentsCache = [{ agent_id: 'a1', name: 'FamilyTutor' }];
    const queueSource = fs.readFileSync(path.join(__dirname, '../../src/renderer/modules/queue-draft.js'), 'utf8');
    vm.runInContext(queueSource, context);
    vm.runInContext(`
      currentCid = "c1";
      __sent = [];
      sendInCurrentConversation = async (content, extra) => {
        __sent.push({ content, extra });
        return { accepted: false };
      };
      setChatRecipient("conversation", { kind: "agent", id: "a1", name: "FamilyTutor" });
      enqueueMessage("c1", "@PastedName visible text", null, {
        recipient: _takeRecipientSnapshotForSend("conversation"),
      });
      __first = _dispatchNextQueued("c1");
    `, context);
    await context.__first;
    expect(context.__sent[0].extra).toMatchObject({
      recipient_agent_id: 'a1',
      recipient_origin: 'user_selection',
    });

    vm.runInContext(`
      messageQueues.set("c1", []);
      enqueueMessage("c1", "please ask @FamilyTutor mid text", null, {
        recipient: _takeRecipientSnapshotForSend("conversation"),
        extra: { mention_agent_ids: ["a1"] },
      });
      __second = _dispatchNextQueued("c1");
    `, context);
    await context.__second;
    expect(context.__sent[1].extra).toEqual({
      mention_agent_ids: ['a1'],
      submit_request_id: expect.stringMatching(/^req_/),
    });
  });

  it('keeps a queued message when optimistic start is followed by server failure', async () => {
    const context = loadConversationRenderer();
    context.messageQueues = new Map();
    context._QUEUE_KEY = (cid: string) => `queue_${cid}`;
    context._DRAFT_KEY = (cid: string) => `draft_${cid}`;
    const queueSource = fs.readFileSync(path.join(__dirname, '../../src/renderer/modules/queue-draft.js'), 'utf8');
    vm.runInContext(queueSource, context);
    vm.runInContext(`
      currentCid = "c1";
      enqueueMessage("c1", "稍后执行", null, { extra: { submit_request_id: "req-queue-1" } });
      sendInCurrentConversation = async (_content, _extra, options) => {
        if (typeof options.onStarted === "function") options.onStarted();
        return {
          accepted: false,
          cid: "c1",
          submit_request_id: "req-queue-1",
          started: true,
          errored: true,
          result: "failure",
        };
      };
      __dispatch = _dispatchNextQueued("c1");
    `, context);
    await context.__dispatch;

    expect(context.messageQueues.get('c1')).toHaveLength(1);
  });

  it('removes a queued message only for an exact server acceptance receipt', async () => {
    const context = loadConversationRenderer();
    context.messageQueues = new Map();
    context._QUEUE_KEY = (cid: string) => `queue_${cid}`;
    context._DRAFT_KEY = (cid: string) => `draft_${cid}`;
    const queueSource = fs.readFileSync(path.join(__dirname, '../../src/renderer/modules/queue-draft.js'), 'utf8');
    vm.runInContext(queueSource, context);
    vm.runInContext(`
      currentCid = "c1";
      enqueueMessage("c1", "稍后执行", null, { extra: { submit_request_id: "req-queue-1" } });
      sendInCurrentConversation = async () => ({
        accepted: true,
        cid: "other-cid",
        submit_request_id: "req-queue-1",
        started: true,
        errored: false,
        result: "success",
      });
      __dispatch = _dispatchNextQueued("c1");
    `, context);
    await context.__dispatch;
    expect(context.messageQueues.get('c1')).toHaveLength(1);

    vm.runInContext(`
      sendInCurrentConversation = async () => ({
        accepted: true,
        cid: "c1",
        submit_request_id: "wrong-request",
        started: true,
        errored: false,
        result: "success",
      });
      __dispatch = _dispatchNextQueued("c1");
    `, context);
    await context.__dispatch;
    expect(context.messageQueues.get('c1')).toHaveLength(1);

    vm.runInContext(`
      sendInCurrentConversation = async () => ({
        accepted: true,
        cid: "c1",
        submit_request_id: "req-queue-1",
        started: true,
        errored: false,
        result: "success",
      });
      __dispatch = _dispatchNextQueued("c1");
    `, context);
    await context.__dispatch;
    expect(context.messageQueues.get('c1')).toHaveLength(0);
  });

  // 回归：表单提交（_mountChatInputForm → sendInConversation）在会话忙时入队，
  // 调用方不带 submit_request_id。没有请求号就拿不到精确受理回执，队首永远
  // 不出队，每次流结束都重放同一条提交（2026-10-14 会话 9bd16b45554a 重发 16 次）。
  it('accepts a busy-queued send without caller request id exactly once', async () => {
    const context = loadConversationRenderer();
    context.messageQueues = new Map();
    context._QUEUE_KEY = (cid: string) => `queue_${cid}`;
    context._DRAFT_KEY = (cid: string) => `draft_${cid}`;
    const queueSource = fs.readFileSync(path.join(__dirname, '../../src/renderer/modules/queue-draft.js'), 'utf8');
    vm.runInContext(queueSource, context);
    context.performance = performance;
    context.pendingConvs.set('c1', {});
    vm.runInContext(`
      currentCid = "c1";
      __queued = sendInConversation("c1", "- ready：yes\\n\\n<agent-input-submission form_id=\\"dabd4cdc5c3be38e\\" agent_id=\\"a1\\">{}</agent-input-submission>", {
        recipient_agent_id: "a1",
        recipient_origin: "user_selection",
      });
    `, context);
    expect(await context.__queued).toMatchObject({ queued: true });

    context.pendingConvs.delete('c1');
    vm.runInContext(`
      __sent = [];
      // 与真实 controller 一致：只有带请求号的发送才能拿到受理回执。
      sendInCurrentConversation = async (_content, extra) => {
        __sent.push(extra);
        const id = String((extra && extra.submit_request_id) || "");
        return id
          ? { accepted: true, cid: "c1", submit_request_id: id, started: true, errored: false, result: "success" }
          : { started: true, errored: false, result: "success" };
      };
      __dispatch = _dispatchNextQueued("c1");
    `, context);
    await context.__dispatch;
    // 下一轮流结束再次排空：已受理的提交不能被重放。
    vm.runInContext('__dispatch = _dispatchNextQueued("c1");', context);
    await context.__dispatch;

    expect(context.__sent).toHaveLength(1);
    expect(context.__sent[0]).toMatchObject({ recipient_agent_id: 'a1', recipient_origin: 'user_selection' });
    expect(context.__sent[0].submit_request_id).toMatch(/^req_/);
    expect(context.messageQueues.get('c1')).toHaveLength(0);
  });

  it('dequeues a legacy persisted row that has no request id instead of replaying it', async () => {
    const context = loadConversationRenderer();
    context.messageQueues = new Map([['c1', [
      { id: 'qlegacy', content: 'form submission', direct: true, extra: { recipient_agent_id: 'a1' } },
    ]]]);
    context._QUEUE_KEY = (cid: string) => `queue_${cid}`;
    context._DRAFT_KEY = (cid: string) => `draft_${cid}`;
    const queueSource = fs.readFileSync(path.join(__dirname, '../../src/renderer/modules/queue-draft.js'), 'utf8');
    vm.runInContext(queueSource, context);
    vm.runInContext(`
      currentCid = "c1";
      __sent = [];
      sendInCurrentConversation = async (_content, extra) => {
        __sent.push(extra);
        const id = String((extra && extra.submit_request_id) || "");
        return id
          ? { accepted: true, cid: "c1", submit_request_id: id, started: true, errored: false, result: "success" }
          : { started: true, errored: false, result: "success" };
      };
      __dispatch = _dispatchNextQueued("c1");
    `, context);
    await context.__dispatch;
    vm.runInContext('__dispatch = _dispatchNextQueued("c1");', context);
    await context.__dispatch;

    expect(context.__sent).toHaveLength(1);
    expect(context.__sent[0]).toMatchObject({ recipient_agent_id: 'a1' });
    expect(context.messageQueues.get('c1')).toHaveLength(0);
  });
});

describe('conversation controller settlement', () => {
  it('settles an aborted send only from onDone and reuses the owning controller', () => {
    const context = loadConversationRenderer();
    const finishes: any[] = [];
    const cleanups: string[] = [];
    let hooks: any = null;
    context.createChatController = (config: any) => {
      hooks = config.hooks;
      return { abort() {} };
    };
    context._taskTurnFinish = (...args: any[]) => finishes.push(args);
    context._finishStreamingMsg = (cid: string) => cleanups.push(cid);
    context._scheduleHistoryReconcileAfterStream = () => {};
    context._updateConvSendUI = () => {};
    context._updateConvSidebarBadge = () => {};
    context.startPolling = () => {};
    context._startRuntimeActorRecovery = () => {};

    const ctrl = context._makeConvChatController('c1');
    context.__ctrl = ctrl;
    vm.runInContext('_convChatCtrls.set("c1", __ctrl)', context);
    const msg = { dataset: {} };
    hooks.onAssistantStart(msg, 'c1');

    expect(context.pendingConvs.get('c1').controller).toBe(ctrl);
    hooks.onAbort(msg, 'c1');
    expect(finishes).toHaveLength(0);
    expect(cleanups).toHaveLength(0);

    hooks.onDone(msg, 'c1', { started: true, aborted: true, errored: false });
    expect(finishes).toHaveLength(1);
    expect(finishes[0][1]).toMatchObject({ aborted: true, errored: false });
    expect(cleanups).toEqual(['c1']);

    hooks.onDone(msg, 'c1', { started: true, aborted: true, errored: false });
    expect(finishes).toHaveLength(1);
    expect(cleanups).toEqual(['c1']);
  });

  it('classifies a server abort as aborted instead of model output failure', async () => {
    const context = loadConversationRenderer();
    context.TextDecoder = TextDecoder;
    context.AbortController = AbortController;
    context.performance = performance;
    context.ensureModelConfigured = () => true;
    context.nowIsoLocal = () => '2026-07-17T00:00:00';
    context._createStreamingAssistantMessage = () => ({ dataset: {} });
    context._handleStreamEvent = () => {};
    context._makeStreamPaintYield = () => () => null;
    const encoded = new TextEncoder().encode(`data: ${JSON.stringify({
      type: 'error',
      aborted: true,
      text: 'stopped',
    })}\n\n`);
    let readCount = 0;
    context.apiFetch = async () => ({
      ok: true,
      body: {
        getReader: () => ({
          read: async () => (readCount++ === 0
            ? { done: false, value: encoded }
            : { done: true, value: undefined }),
        }),
      },
    });
    let aborts = 0;
    let errors = 0;
    let doneResult: any = null;
    const controller = context.createChatController({
      historyEl: { dataset: {} },
      getCurrentId: () => 'c1',
      streamEndpoint: () => '/stream',
      features: { bindInput: false, scrollPin: false },
      hooks: {
        appendHistoryMessage: () => ({ dataset: {} }),
        onAbort: () => { aborts += 1; },
        onError: () => { errors += 1; },
        onDone: (_msg: any, _cid: string, result: any) => { doneResult = result; },
      },
    });

    const result = await controller.send('hello');

    expect(aborts).toBe(1);
    expect(errors).toBe(0);
    expect(result).toMatchObject({ started: true, aborted: true, errored: false });
    expect(doneResult).toMatchObject({ started: true, aborted: true, errored: false });
  });

  it.each([
    ['matching receipt', { type: 'accepted', accepted: true, cid: 'c1', submit_request_id: 'req-1' }, true],
    ['different conversation', { type: 'accepted', accepted: true, cid: 'c2', submit_request_id: 'req-1' }, false],
    ['different submit request', { type: 'accepted', accepted: true, cid: 'c1', submit_request_id: 'req-2' }, false],
    ['ordinary persisted user-message event', {
      type: 'event',
      event: {
        stream: 'group',
        data: {
          type: 'message',
          cid: 'c1',
          msg: { from: 'user', action_request_id: 'req-1' },
        },
      },
    }, false],
  ])('derives acceptance only from a %s', async (_label, event, accepted) => {
    const context = loadConversationRenderer();
    context.TextDecoder = TextDecoder;
    context.AbortController = AbortController;
    context.performance = performance;
    context.ensureModelConfigured = () => true;
    context.nowIsoLocal = () => '2026-07-17T00:00:00';
    context._createStreamingAssistantMessage = () => ({ dataset: {} });
    context._handleStreamEvent = () => {};
    context._makeStreamPaintYield = () => () => null;
    const encoded = new TextEncoder().encode(`data: ${JSON.stringify(event)}\n\n`);
    let readCount = 0;
    context.apiFetch = async () => ({
      ok: true,
      body: {
        getReader: () => ({
          read: async () => (readCount++ === 0
            ? { done: false, value: encoded }
            : { done: true, value: undefined }),
        }),
      },
    });
    const controller = context.createChatController({
      historyEl: { dataset: {} },
      getCurrentId: () => 'c1',
      streamEndpoint: () => '/stream',
      features: { bindInput: false, scrollPin: false },
      hooks: { appendHistoryMessage: () => ({ dataset: {} }) },
    });

    const result = await controller.send('hello', { submit_request_id: 'req-1' });

    if (accepted) {
      expect(result).toMatchObject({ accepted: true, cid: 'c1', submit_request_id: 'req-1' });
    } else {
      expect(result.accepted).not.toBe(true);
    }
  });

  it.each([
    [false, 0],
    [true, 1],
  ])('renders a stream event only when the conversation is the active view (isViewActive=%s)', async (active, expected) => {
    const context = loadConversationRenderer();
    context.TextDecoder = TextDecoder;
    context.AbortController = AbortController;
    context.performance = performance;
    context.ensureModelConfigured = () => true;
    context.nowIsoLocal = () => '2026-07-17T00:00:00';
    context._createStreamingAssistantMessage = () => ({ dataset: {} });
    context._makeStreamPaintYield = () => () => null;
    let handled = 0;
    context._handleStreamEvent = () => { handled += 1; };
    const encoded = new TextEncoder().encode(`data: ${JSON.stringify({ type: 'progress', text: 'x' })}\n\n`);
    let readCount = 0;
    context.apiFetch = async () => ({
      ok: true,
      body: {
        getReader: () => ({
          read: async () => (readCount++ === 0
            ? { done: false, value: encoded }
            : { done: true, value: undefined }),
        }),
      },
    });
    const controller = context.createChatController({
      historyEl: { dataset: {} },
      getCurrentId: () => 'c1',
      isViewActive: () => active,
      streamEndpoint: () => '/stream',
      features: { bindInput: false, scrollPin: false },
      hooks: { appendHistoryMessage: () => ({ dataset: {} }) },
    });

    await controller.send('hello');

    expect(handled).toBe(expected);
  });

  it('does not mint an actor placeholder for a non-visible conversation', () => {
    const context = loadConversationRenderer();
    context.currentCid = 'c1';
    expect(context._ensureActorPlaceholder('c2', 'prd-agent')).toBeNull();
  });

  it('does not append a welcome placeholder into another conversation view', () => {
    const context = loadConversationRenderer();
    context.currentCid = 'c1';
    const appended: any[] = [];
    const host = {
      appendChild: (node: any) => { appended.push(node); return node; },
      scrollTop: 0,
      scrollHeight: 0,
    };
    context.document.getElementById = () => host;
    context.document.createElement = () => ({ dataset: {}, innerHTML: '', className: '' });

    expect(context._appendWelcomeThinkingPlaceholder('c2')).toBeNull();
    expect(appended).toHaveLength(0);

    const own = context._appendWelcomeThinkingPlaceholder('c1');
    expect(own).not.toBeNull();
    expect(appended).toHaveLength(1);
  });

  it('renders a server abort as stopped instead of a model error', () => {
    const context = loadConversationRenderer();
    context.currentCid = 'c1';
    let stopped = 0;
    let errors = 0;
    context._streamingMarkAborted = () => { stopped += 1; };
    context._streamingSetError = () => { errors += 1; };

    context._handleStreamEvent('c1', {}, { type: 'error', aborted: true, text: 'stopped' });

    expect(stopped).toBe(1);
    expect(errors).toBe(0);
  });

  it.each([
    [{ started: true, aborted: false, errored: false }, 'success'],
    [{ started: true, aborted: false, errored: true }, 'failure'],
    [{ started: true, aborted: true, errored: false }, 'cancelled'],
  ])('returns the terminal chat result from controller state %#', async (terminal, expected) => {
    const context = loadConversationRenderer();
    context.performance = performance;
    context._taskTurnStart = () => {};
    context._makeConvChatController = (_cid: string, options: any) => ({
      abort() {},
      async send() {
        options.onStarted();
        options.onDone(terminal);
        return terminal;
      },
    });

    const result = await context.sendInConversation('c1', 'hello');

    expect(result.result).toBe(expected);
  });

  it('returns failure for a controller preflight rejection', async () => {
    const context = loadConversationRenderer();
    context.performance = performance;
    context._makeConvChatController = () => ({
      abort() {},
      async send() {
        return { started: false, aborted: false, errored: false, reason: 'model_not_configured' };
      },
    });

    const result = await context.sendInConversation('c1', 'hello');

    expect(result.result).toBe('failure');
  });
});

describe('new chat quick-start scenarios', () => {
  it('falls back to commander without toast when the scenario agent is missing', async () => {
    const context = loadConversationRenderer();
    const toasts: any[] = [];
    let clickHandler: Function | null = null;
    const input = {
      value: '',
      focused: false,
      selection: [0, 0],
      focus() { this.focused = true; },
      setSelectionRange(start: number, end: number) { this.selection = [start, end]; },
      dispatchEvent() {},
    };
    const chip = {
      dataset: { scenario: 'ui_design' },
      addEventListener(type: string, fn: Function) {
        if (type === 'click') clickHandler = fn;
      },
    };
    const row = {
      dataset: {},
      querySelectorAll: () => [chip],
    };

    context._agentsCache = [];
    context.uiToast = (...args: any[]) => toasts.push(args);
    context.autoGrow = () => {};
    context.Event = class {
      type: string;
      constructor(type: string) { this.type = type; }
    };
    context.document.getElementById = (id: string) => {
      if (id === 'new-chat-scenarios') return row;
      if (id === 'new-chat-input') return input;
      return null;
    };

    context._initEmptyStateScenarios();
    expect(clickHandler).toBeTruthy();
    await clickHandler!();

    expect(context.getChatRecipient('new-chat')).toMatchObject({ kind: 'commander' });
    expect(input.value).toContain('Design the UI');
    expect(input.focused).toBe(true);
    expect(toasts).toHaveLength(0);
  });
});

describe('F2 original form continuation mount', () => {
  it.each(['matching', 'matching-aborted', 'wrong-cid', 'wrong-key', 'no-acceptance', 'queued-no-acceptance'])('F2 only an exact accepted receipt closes pending after stream failure: %s', async mode => {
    const context = loadConversationRenderer();
    let options: any;
    const message = { form: { form_id: 'form-one', submitted: true, values: { period: '2026-11' }, continuation_pending: true } };
    context.window.renderChatInputForm = (_host: unknown, _message: unknown, opts: any) => { options = opts; };
    context.apiFetch = async () => ({ json: async () => ({ ok: true, submission: {
      text: 'exact saved encoded text', agent_id: 'policy', submit_request_id: 'form-stable-key', continuation_pending: true,
    } }) });
    context.sendInConversation = async () => ({ errored: mode !== 'queued-no-acceptance', aborted: mode === 'matching-aborted',
      accepted: !mode.endsWith('no-acceptance'), cid: mode === 'wrong-cid' ? 'foreign' : 'c1',
      submit_request_id: mode === 'wrong-key' ? 'foreign' : 'form-stable-key' });
    context._mountChatInputForm({}, { dataset: { msgId: 'original-msg' } }, message, { cid: 'c1' });
    const send = options.onSubmit('', message.form.values, []);
    if (mode.startsWith('matching')) { await expect(send).resolves.toBeUndefined(); expect(message.form.continuation_pending).toBe(false); }
    else if (mode === 'queued-no-acceptance') { await expect(send).resolves.toBeUndefined(); expect(message.form.continuation_pending).toBe(true); }
    else { await expect(send).rejects.toThrow(); expect(message.form.continuation_pending).toBe(true); }
  });

  it('F2 invalidates mounted Continue when accepted/stopped history clears pending, including legacy missing flags', () => {
    const context = loadConversationRenderer();
    const mounted = { dataset: { formContinuationPending: '1' } };
    const element = { querySelector: (selector: string) => selector === '.chat-input-form' || selector === '.chat-input-form.is-submitted' ? mounted : null };
    expect(context._messageRecordHasMountedSidecars({ form: { submitted: true, continuation_pending: true } }, element)).toBe(true);
    for (const form of [{ submitted: true, continuation_pending: false }, { submitted: true }]) {
      expect(context._messageRecordHasMountedSidecars({ form }, element)).toBe(false);
    }
  });

  it('rejects a failed mark without invoking send, so the awaiting widget can unlock', async () => {
    const context = loadConversationRenderer();
    let options: any;
    context.window.renderChatInputForm = (_host: unknown, _message: unknown, opts: any) => { options = opts; };
    context.apiFetch = async () => ({ json: async () => ({ ok: false, error: 'synthetic mark failure' }) });
    let sendCalls = 0;
    context.sendInConversation = async () => { sendCalls++; };
    context._mountChatInputForm({}, { dataset: { msgId: 'original-msg' } }, { form: { form_id: 'form-one' } }, { cid: 'c1' });
    await expect(options.onSubmit('', { period: '2026-11' }, [])).rejects.toThrow();
    expect(sendCalls).toBe(0);
  });

  it('forwards host stable identity/text through the existing send seam and reports failures', async () => {
    const context = loadConversationRenderer();
    let options: any;
    context.window.renderChatInputForm = (_host: unknown, _message: unknown, opts: any) => { options = opts; };
    const posts: any[] = [], sends: any[] = [];
    context.apiFetch = async (_url: string, request: any) => { posts.push(JSON.parse(request.body)); return { json: async () => ({ ok: true,
      submission: { text: 'exact saved encoded text', agent_id: 'policy', submit_request_id: 'form-stable-key' } }) }; };
    context.sendInConversation = async (...args: any[]) => { sends.push(args); return { errored: true, queued: false }; };
    context._mountChatInputForm({}, { dataset: { msgId: 'original-msg' } }, { form: { form_id: 'form-one', submitted: true, values: { period: '2026-11' }, continuation_pending: true } }, { cid: 'c1' });
    expect(posts).toHaveLength(0); expect(sends).toHaveLength(0);
    await expect(options.onSubmit('', { period: '2026-11' }, [])).rejects.toThrow();
    expect(posts).toEqual([{ msgId: 'original-msg', formId: 'form-one', values: { period: '2026-11' } }]);
    expect(sends[0]).toEqual(['c1', 'exact saved encoded text', { recipient_agent_id: 'policy', recipient_origin: 'user_selection', submit_request_id: 'form-stable-key' }]);
  });
});
