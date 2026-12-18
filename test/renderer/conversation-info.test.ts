import { describe, it, expect, vi } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as vm from 'node:vm';

type RenderFilesResult = {
  html: string;
  counts: {
    files: string;
    attachments: string;
    collaboration: string;
    protocol: string;
  };
  urls: string[];
  focusCalls: Array<[string, string, string]>;
  panelHidden: boolean;
};

function renderFilesResult(snapshot: {
  history: any[];
  historyError?: boolean;
  files: any;
  attachments?: any[];
  actors?: any[];
  runtime?: any;
  collaboration?: any;
  wakeRequests?: any[];
  protocolEvents?: any[];
  protocolError?: string;
  protocolResponse?: any;
  executions?: any[];
  nativeProjection?: any;
  nativeDetail?: any;
  selectedTaskId?: string;
  invokeHook?: (channel: string, payload: any) => any;
  receipts?: Record<string, any>;
  conversationTitle?: string;
  syncEnabled?: boolean;
  assets?: any[];
  extractionStatus?: any;
  candidates?: any[];
  activeTab?: 'files' | 'attachments' | 'collaboration' | 'protocol' | 'carried';
  panelClosed?: boolean;
  openRunCenterForTask?: (conversationId: string) => boolean;
}, afterMount?: (context: any) => Promise<void> | void): Promise<RenderFilesResult> {
  const elements = new Map<string, any>();
  const getEl = (id: string) => {
    if (!elements.has(id)) {
      elements.set(id, {
        id,
        hidden: false,
        innerHTML: '',
        textContent: '',
        dataset: {},
        classList: { toggle() {}, add() {}, remove() {} },
        setAttribute() {},
        addEventListener(type: string, fn: () => void) { this[`on${type}`] = fn; },
      });
    }
    return elements.get(id);
  };
  const tabs = [
    { dataset: { infoTab: 'files' }, classList: { toggle() {} }, addEventListener(type: string, fn: () => void) { (this as any)[`on${type}`] = fn; } },
    { dataset: { infoTab: 'attachments' }, classList: { toggle() {} }, addEventListener(type: string, fn: () => void) { (this as any)[`on${type}`] = fn; } },
    { dataset: { infoTab: 'collaboration' }, classList: { toggle() {} }, addEventListener(type: string, fn: () => void) { (this as any)[`on${type}`] = fn; } },
    { dataset: { infoTab: 'protocol' }, classList: { toggle() {} }, addEventListener(type: string, fn: () => void) { (this as any)[`on${type}`] = fn; } },
    { dataset: { infoTab: 'carried' }, classList: { toggle() {} }, addEventListener(type: string, fn: () => void) { (this as any)[`on${type}`] = fn; } },
  ];
  const urls: string[] = [];
  const focusCalls: Array<[string, string, string]> = [];

  const context: any = {
    currentUserId: 'account-a',
    console,
    setTimeout,
    clearTimeout,
    encodeURIComponent,
    Date,
    Map,
    Array,
    String,
    Number,
    RegExp,
    createLogger: () => ({ warn() {}, info() {}, error() {} }),
    t: (key: string) => key,
    escapeHtml: (s: unknown) => String(s ?? '').replace(/[&<>"]/g, (c) => ({
      '&': '&amp;',
      '<': '&lt;',
      '>': '&gt;',
      '"': '&quot;',
    }[c] || c)),
    conversations: [{ conversation_id: 'c1', title: 'Current title' }],
    apiFetch: async (url: string) => {
      urls.push(url);
      if (url.includes('/history') && snapshot.historyError) throw new Error('Synthetic history read unavailable');
      return ({
      json: async () => {
        if (url.includes('/history')) return { ok: true, conversation: { title: snapshot.conversationTitle || 'Current title' }, history: snapshot.history };
        if (url.includes('/files')) return { ok: true, ...snapshot.files };
        if (url.includes('/attachments')) return { ok: true, items: snapshot.attachments || [] };
        if (url.includes('/wake-requests')) return { ok: true, requests: snapshot.wakeRequests || [] };
        if (url.includes('/protocol-events')) return snapshot.protocolResponse || (snapshot.protocolError ? { ok: false, error: snapshot.protocolError } : { ok: true, events: snapshot.protocolEvents || [] });
        if (url.includes('/members')) return { ok: true, actors: snapshot.actors || [] };
        if (url.includes('/runtime')) return { ok: true, ...(snapshot.runtime || {}), ...(snapshot.collaboration ? { collaboration: snapshot.collaboration } : {}) };
        return { ok: false, error: 'unknown' };
      },
    });
    },
    document: {
      readyState: 'complete',
      getElementById: getEl,
      querySelectorAll: () => tabs,
      addEventListener() {},
    },
    window: {
      addEventListener() {},
      uiIconHtml: (name: string) => `[${name}]`,
      fileKindIconHtml: () => '',
      focusConversationAttention: (kind: string, ref: string, messageId: string) => {
        focusCalls.push([kind, ref, messageId]);
        return true;
      },
      ...(snapshot.openRunCenterForTask ? {
        openRunCenterForTask: snapshot.openRunCenterForTask,
        uiButton: (options: any) => `<button type="button" class="${options.className || ''}" data-open-run-center-for-task>${options.label}</button>`,
      } : {}),
      cogseed: {
        sync: {
          getEnabled: async () => ({ ok: true, enabled: snapshot.syncEnabled === true }),
        },
        invoke: async (channel: string, payload?: any) => {
          if (snapshot.invokeHook) {
            const result = snapshot.invokeHook(channel, payload);
            if (result !== undefined) return result;
          }
          if (channel === 'cogseed.task.conversation') return snapshot.nativeProjection || { conversationId: 'c1', tasks: [], roots: [] };
          if (channel === 'cogseed.session.read') return snapshot.nativeDetail || { collaboration: null };
          if (channel === 'p3394.execution.list') {
            return { ok: true, executions: snapshot.executions || [] };
          }
          if (channel === 'p3394.contextReuseReceipt.read') {
            const receipt = (snapshot.receipts || {})[payload && payload.executionId];
            return receipt ? { ok: true, receipt } : { ok: false, error: 'not found' };
          }
          if (channel === 'cognition.assets.list') {
            if ((snapshot as any).cognitionAssetsFail) throw new Error('ipc down');
            return { ok: true, assets: snapshot.assets || [] };
          }
          if (channel === 'sessionImport.extractionStatus') {
            return { ok: true, status: snapshot.extractionStatus || null };
          }
          if (channel === 'recall.candidates.list') {
            return { ok: true, candidates: snapshot.candidates || [] };
          }
          return { ok: false, error: 'unexpected channel' };
        },
      },
    },
  };
  context.window.window = context.window;
  vm.createContext(context);
  const buttonSource = fs.readFileSync(path.join(__dirname, '../../src/renderer/modules/ui-button.js'), 'utf8');
  vm.runInContext(buttonSource, context);
  const policySource = fs.readFileSync(path.join(__dirname, '../../src/renderer/modules/file-operation-policy.js'), 'utf8');
  vm.runInContext(policySource, context);
  const source = fs.readFileSync(path.join(__dirname, '../../src/renderer/modules/conversation-info.js'), 'utf8');
  vm.runInContext(source, context);
  context.window.ConversationInfo.bind('c1', { taskId: snapshot.selectedTaskId });
  // 面板默认关闭（index.html: <aside hidden>），数据在 _setOpen(true) →
  // refresh → _load 时才加载。旧 harness 假设「bind 已保证打开」导致注入的
  // snapshot（collaboration/protocolEvents/executions）从未进入渲染状态——
  // 22 个测试因此全部渲染空态。这里显式模拟用户打开面板。
  context.window.ConversationInfo.open();
  // Tab 条已移除（9.1 五段折叠面板重构），无需点击 tab 切换；
  // 五段内容全部在 #conversation-info-body 的 innerHTML 中。
  if (snapshot.panelClosed === true) {
    getEl('conversation-info-toggle').onclick();
  }
  // open() → refresh → _load 是异步 Promise.all（多个 apiFetch/ipc），单次
  // setTimeout(0) 常等不到数据。轮询 body 直到非初始空态或超时（最多 2s）。
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const settle = () => {
      try {
        if (afterMount) return afterMount(context).then(() => resolve({
          html: getEl('conversation-info-body').innerHTML,
          counts: {
            files: String(snapshot.files?.count ?? (Array.isArray(snapshot.files?.items) ? snapshot.files.items.length : 0)),
            attachments: String(Array.isArray(snapshot.attachments) ? snapshot.attachments.length : 0),
            collaboration: snapshot.collaboration ? '1' : '',
            protocol: String(Array.isArray(snapshot.protocolEvents) ? snapshot.protocolEvents.length : (Array.isArray(snapshot.protocolResponse?.protocol_events) ? snapshot.protocolResponse.protocol_events.length : 0)),
          },
          urls,
          focusCalls,
          panelHidden: getEl('conversation-info-panel').hidden === true,
          cognitionStrip: {
            html: getEl('chat-cognition-strip').innerHTML,
            hidden: getEl('chat-cognition-strip').hidden === true,
          },
        }), reject);
        resolve({
          html: getEl('conversation-info-body').innerHTML,
          counts: {
            files: String(snapshot.files?.count ?? (Array.isArray(snapshot.files?.items) ? snapshot.files.items.length : 0)),
            attachments: String(Array.isArray(snapshot.attachments) ? snapshot.attachments.length : 0),
            collaboration: snapshot.collaboration ? '1' : '',
            protocol: String(Array.isArray(snapshot.protocolEvents) ? snapshot.protocolEvents.length : (Array.isArray(snapshot.protocolResponse?.protocol_events) ? snapshot.protocolResponse.protocol_events.length : 0)),
          },
          urls,
          focusCalls,
          panelHidden: getEl('conversation-info-panel').hidden === true,
          cognitionStrip: {
            html: getEl('chat-cognition-strip').innerHTML,
            hidden: getEl('chat-cognition-strip').hidden === true,
          },
        });
      } catch (err) {
        reject(err);
      }
    };
    const body = getEl('conversation-info-body');
    const initial = body.innerHTML;
    const poll = () => {
      // 数据加载完成后 _renderBody 会重写 body；或已超时则按现状结算。
      if (body.innerHTML !== initial || Date.now() - started > 2000) return settle();
      setTimeout(poll, 10);
    };
    poll();
  });
}

function renderFilesHtml(snapshot: {
  history: any[];
  files: any;
  attachments?: any[];
  actors?: any[];
  runtime?: any;
  collaboration?: any;
  syncEnabled?: boolean;
  activeTab?: 'files' | 'attachments' | 'collaboration' | 'protocol';
}, afterMount?: (context: any) => Promise<void> | void): Promise<string> {
  return renderFilesResult(snapshot, afterMount).then((result) => result.html);
}

describe('ConversationInfo Collaboration tab shell', () => {
  it('does not expose the unsupported legacy Tasks tab', () => {
    const html = fs.readFileSync(path.join(__dirname, '../../src/renderer/index.html'), 'utf8');

    expect(html).not.toContain('data-info-tab="tasks"');
    expect(html).not.toContain('conversation_info.tab_tasks');
    // 9.1 统一框架：右侧从 5 个互斥 tab 收敛为「运行上下文」单列五段，不再有任何 tab。
    expect(html).not.toContain('data-info-tab=');
    expect(html).toContain('id="conversation-info-body"');
    expect(html).toContain('conversation_info.title');
  });

  it('honors the requested run-context tab when opened externally', async () => {
    const result = await renderFilesResult({
      history: [], files: { items: [], count: 0 },
    }, async (context) => {
      context.window.ConversationInfo.openAndSetTab('proof');
      const body = context.document.getElementById('conversation-info-body');
      for (let index = 0; index < 100 && body.innerHTML.includes('Loading'); index += 1) {
        await new Promise((resolve) => setTimeout(resolve, 0));
      }
    });

    expect(result.html).toContain('class="run-context-tab is-active" data-run-context-tab="proof"');
    expect(result.html).toContain('class="run-context-pane" data-run-context-pane="proof"');
    expect(result.html).toContain('class="run-context-pane" hidden data-run-context-pane="runs"');
  });

  it('opens all runs for the bound conversation from the run context', async () => {
    const openRunCenterForTask = vi.fn(() => true);
    const result = await renderFilesResult({
      history: [], files: { items: [], count: 0 }, openRunCenterForTask,
    }, async (context) => {
      const body = context.document.getElementById('conversation-info-body');
      body.onclick({
        target: {
          closest: (selector: string) => selector === '[data-open-run-center-for-task]' ? {} : null,
        },
        preventDefault: vi.fn(),
        stopPropagation: vi.fn(),
      });
    });

    expect(result.html).toContain('data-open-run-center-for-task');
    expect(openRunCenterForTask).toHaveBeenCalledWith('c1');
  });

  it('renders a single run-context panel instead of per-feature tabs', () => {
    const html = fs.readFileSync(path.join(__dirname, '../../src/renderer/index.html'), 'utf8');

    expect(html).toContain('id="conversation-info-panel"');
    expect(html).toContain('id="conversation-info-body"');
    expect(html).toContain('conversation_info.title');
    expect(html).not.toContain('data-info-tab="collaboration"');
    expect(html).not.toContain('data-info-tab="agent-activity"');
  });

  it('renders the five-type count grid (0 when nothing is saved) and relation-linked assets, per conversation', async () => {
    const result = await renderFilesResult({
      history: [],
      files: { root: '/tmp/workspace', rootExists: true, truncated: false, count: 0, items: [] },
      attachments: [],
      assets: [
        {
          id: 'asset-x',
          category: 'template',
          title: 'PR 模板',
          candidateRefs: ['cand-none'],
          relationRefs: [{ type: 'conversation', id: 'c1' }],
        },
        {
          id: 'asset-y',
          category: 'personal',
          title: '另一个会话的资产',
          candidateRefs: ['cand-other'],
          relationRefs: [{ type: 'conversation', id: 'c2' }],
        },
      ],
      candidates: [],
    });

    // 五类计数框始终显示：本会话 template 保存 1，其余为 0。
    expect(result.html).toContain('run-context-assets');
    const cellCount = Array.from(result.html.matchAll(/<div class="run-context-asset">/g)).length;
    expect(cellCount).toBe(5);
    expect(result.html).toMatch(/<strong>1<\/strong>[\s\S]*<strong>0<\/strong>/);
    expect(result.html).toContain('已保存资产');
    expect(result.html).toContain('PR 模板');
    // 只显示 relationRefs（type:'conversation'）指向本会话（c1）的资产。
    expect(result.html).not.toContain('另一个会话的资产');
    expect(result.html).toContain('已保存');
  });

  it('shows the extracting hint while background extraction is pending and hides it when done', async () => {
    const pending = await renderFilesResult({
      history: [],
      files: { root: '/tmp/workspace', rootExists: true, truncated: false, count: 0, items: [] },
      attachments: [],
      assets: [],
      extractionStatus: { status: 'pending' },
    });
    expect(pending.html).toContain('run-context-extracting');
    expect(pending.html).toContain('正在后台提炼认知资产');
    // 提取中：五类计数框仍在（全部 0），不显示空态。
    expect(pending.html).toContain('run-context-assets');
    expect(pending.html).not.toContain('这个会话还没有保存认知信息');

    const done = await renderFilesResult({
      history: [],
      files: { root: '/tmp/workspace', rootExists: true, truncated: false, count: 0, items: [] },
      attachments: [],
      assets: [{ category: 'template', title: 'T1' }],
      extractionStatus: { status: 'done', cognitions: { personal: 1, rule: 0, template: 1, skill_method: 0 } },
    });
    expect(done.html).not.toContain('run-context-extracting');
    // 无候选、无本会话关系资产 → 空态（五类仍显示 0）。
    expect(done.html).toContain('这个会话还没有保存认知信息');
  });

  it('renders this-conversation candidates with confirm/dismiss actions and filters out other conversations', async () => {
    const result = await renderFilesResult({
      history: [],
      files: { root: '/tmp/workspace', rootExists: true, truncated: false, count: 0, items: [] },
      attachments: [],
      candidates: [
        {
          id: 'cand-1',
          status: 'pending_review',
          judgment: '偏好 TypeScript',
          value: '减少沟通成本',
          suggestedType: 'personal',
          sourceRefs: [{ kind: 'conversation', id: 'c1' }],
        },
        {
          id: 'cand-2',
          status: 'pending_review',
          judgment: '提交前必须过 lint',
          suggestedType: 'rule',
          applicableWhen: ['提交代码前'],
          forbiddenWhen: ['紧急热修'],
          sourceRefs: [{ kind: 'conversation', id: 'c1' }],
        },
        {
          id: 'cand-other',
          status: 'pending_review',
          judgment: '另一个会话的候选',
          suggestedType: 'personal',
          sourceRefs: [{ kind: 'conversation', id: 'c2' }],
        },
      ],
    });

    expect(result.html).toContain('本会话待确认');
    expect(result.html).toContain('偏好 TypeScript');
    expect(result.html).toContain('提交前必须过 lint');
    // 只渲染本会话（c1）的候选，其他会话的候选被过滤掉。
    expect(result.html).not.toContain('另一个会话的候选');
    // 确认入口与规则边界。「忽略」按钮已删（审计 R1④ 残余，拍板项 #4，
    // 2026-09-28）：就地忽略与「待我处理」完全重叠且更弱——忽略走候选详情。
    expect(result.html).toContain('data-candidate-review="cand-1"');
    expect(result.html).not.toContain('data-candidate-ignore');
    expect(result.html).toContain('提交代码前');
    expect(result.html).toContain('紧急热修');
  });

  it('renders settled assets for confirmed candidates and relation-linked assets', async () => {
    const result = await renderFilesResult({
      history: [],
      files: { root: '/tmp/workspace', rootExists: true, truncated: false, count: 0, items: [] },
      attachments: [],
      candidates: [
        {
          id: 'cand-done',
          status: 'confirmed',
          judgment: '支付回调用重试队列',
          promotedAssetId: 'asset-1',
          suggestedType: 'skill_method',
          sourceRefs: [{ kind: 'conversation', id: 'c1' }],
        },
      ],
      assets: [
        { id: 'asset-1', category: 'skill_method', title: '支付重试队列', candidateRefs: ['cand-done'] },
        { id: 'asset-fact', category: 'fact', title: '支付接口约定', relationRefs: [{ type: 'conversation', id: 'c1' }] },
      ],
    });

    expect(result.html).toContain('已保存资产');
    expect(result.html).toContain('支付重试队列');
    expect(result.html).toContain('已保存');
    // 本会话类别计数覆盖五种正式资产，包括事实与知识。
    const settledMarkup = result.html;
    expect(settledMarkup).toContain('技能与方法');
    expect(settledMarkup).toMatch(/技能与方法<\/span><strong>1<\/strong>/);
    expect(settledMarkup).toContain('事实与知识');
    expect(settledMarkup).toMatch(/事实与知识<\/span><strong>1<\/strong>/);
  });

  it('shows an empty state when the conversation has no cognition yet', async () => {
    const result = await renderFilesResult({
      history: [],
      files: { root: '/tmp/workspace', rootExists: true, truncated: false, count: 0, items: [] },
      attachments: [],
      candidates: [],
    });

    expect(result.html).toContain('这个会话还没有保存认知信息');
  });

  it('renders the Collaboration empty state in the drawer body', async () => {
    const result = await renderFilesResult({
      activeTab: 'collaboration',
      history: [],
      files: { root: '/tmp/workspace', rootExists: true, truncated: false, count: 0, items: [] },
      attachments: [],
      actors: [],
      runtime: { processing: false },
      collaboration: null,
      wakeRequests: [],
    });

    expect(result.html).toContain('No active collaboration yet.');
  });

  it('renders task overview from collaboration snapshot', async () => {
    const result = await renderFilesResult({
      activeTab: 'collaboration',
      history: [],
      files: { root: '/tmp/workspace', rootExists: true, truncated: false, count: 0, items: [] },
      attachments: [],
      actors: [],
      runtime: { processing: true },
      collaboration: {
        run_id: 'wf-1',
        objective: 'Ship the release note draft',
        status: 'running',
        phase: 'drafting',
        steps: [{ title: 'Draft', status: 'running' }],
      },
    });

    expect(result.html).toContain('Ship the release note draft');
    expect(result.html).toContain('drafting');
    expect(result.html).toContain('Running');
  });

  it('renders preload state from the KSTAR lifecycle snapshot rather than history heuristics', async () => {
    const result = await renderFilesResult({
      activeTab: 'collaboration',
      history: [{
        from: 'commander',
        kstarDecision: {
          required: true,
          expectation: {
            task: '审查 OAuth 登录实现',
            action_hat: '检查 callback 与 token exchange',
            result_hat: '输出带文件行号的风险清单',
          },
        },
      }],
      files: { root: '/tmp/workspace', rootExists: true, truncated: false, count: 0, items: [] },
      attachments: [],
      actors: [],
      runtime: { processing: false, kstarLifecycle: { status: 'preload_preview' } },
      collaboration: { objective: 'Audit OAuth', status: 'running', phase: 'review', steps: [] },
    });

    expect(result.html).toContain('Audit OAuth');
    expect(result.html).not.toContain('conversation-info-collaboration-prediction');
    expect(result.html).not.toContain('预测 R̂');
    expect(result.html).toContain('Preloaded, not active yet');
    expect(result.html).not.toContain('输出带文件行号的风险清单');
  });

  it('does not infer KSTAR preload from history when lifecycle is absent', async () => {
    const result = await renderFilesResult({
      activeTab: 'collaboration',
      history: [{
        from: 'commander',
        kstarDecision: { required: true, expectation: { task: '审查 OAuth 登录实现', result_hat: '输出风险清单' } },
      }],
      files: { root: '/tmp/workspace', rootExists: true, truncated: false, count: 0, items: [] },
      attachments: [],
      actors: [],
      runtime: { processing: false },
      collaboration: { objective: 'Audit OAuth', status: 'running', phase: 'review', steps: [] },
    });

    expect(result.html).not.toContain('Preloaded, not active yet');
  });

  it('renders Agent Activity as a section inside the collaboration drawer', async () => {
    const result = await renderFilesResult({
      activeTab: 'collaboration',
      history: [],
      files: { root: '/tmp/workspace', rootExists: true, truncated: false, count: 0, items: [] },
      attachments: [],
      actors: [{ kind: 'agent', id: 'deep', name: 'DeepResearcher' }],
      runtime: { processing: true, in_flight: ['deep'], active_turns: [{ actor: 'deep', turn_id: 'turn-1' }] },
      collaboration: { objective: 'Ship the release note draft', status: 'running', phase: 'drafting', steps: [] },
    });

    expect(result.html).toContain('Agent Activity');
    expect(result.html).toContain('DeepResearcher');
  });

  it('renders an attention-needed section from pending wake state', async () => {
    const result = await renderFilesResult({
      activeTab: 'collaboration',
      history: [],
      files: { root: '/tmp/workspace', rootExists: true, truncated: false, count: 0, items: [] },
      attachments: [],
      actors: [],
      runtime: { processing: false },
      collaboration: { objective: 'Audit release', status: 'blocked', phase: 'review', steps: [] },
      wakeRequests: [{ id: 'wake-1', status: 'pending', agent_name: 'Researcher' }],
    });

    expect(result.html).toContain('Attention Needed');
    expect(result.html).toContain('Researcher');
    expect(result.html).toContain('Open in chat');
  });

  it('renders active shared-context conflicts as read-only attention items', async () => {
    const result = await renderFilesResult({
      activeTab: 'collaboration',
      history: [],
      files: { root: '/tmp/workspace', rootExists: true, truncated: false, count: 0, items: [] },
      attachments: [],
      actors: [],
      runtime: { processing: false },
      collaboration: {
        objective: 'Audit release',
        status: 'running',
        phase: 'review',
        steps: [],
        active_conflicts: [{
          id: 'wconflict-1',
          conflict_key: 'market.entry_mode',
          status: 'detected',
          proposal_ids: ['p1', 'p2'],
          affected_step_ids: ['step-final'],
        }],
      },
    });

    expect(result.html).toContain('Different views: market.entry_mode');
    expect(result.html).toContain('2 proposals · 1 affected steps · detected');
    expect(result.html).toContain('Open in chat');
    expect(result.html).not.toContain('data-conflict-resolve');
    expect(result.html).not.toContain('Approve');
    expect(result.html).not.toContain('Reject');
  });

  it('routes attention items back to their main-chat card and closes the drawer', async () => {
    const result = await renderFilesResult({
      activeTab: 'collaboration',
      history: [],
      files: { root: '/tmp/workspace', rootExists: true, truncated: false, count: 0, items: [] },
      attachments: [],
      actors: [],
      runtime: { processing: false },
      collaboration: { objective: 'Audit release', status: 'blocked', phase: 'review', steps: [] },
      wakeRequests: [{ id: 'wake-1', source_message_id: 'msg-7', status: 'pending', agent_name: 'Researcher' }],
    }, async (context) => {
      const item = {
        dataset: { attentionKind: 'wake', openInChat: 'wake-1', openInChatMessageId: 'msg-7' },
      };
      const button = {
        closest(selector: string) {
          if (selector === '.conversation-info-collaboration-open-in-chat') return this;
          if (selector === '[data-attention-kind][data-open-in-chat]') return item;
          return null;
        },
      };
      await context.document.getElementById('conversation-info-body').onclick({
        target: button,
        preventDefault() {},
        stopPropagation() {},
      });
    });

    expect(result.focusCalls).toEqual([['wake', 'wake-1', 'msg-7']]);
    expect(result.panelHidden).toBe(true);
  });

  it('does not render approval action buttons inside the attention section', async () => {
    const result = await renderFilesResult({
      activeTab: 'collaboration',
      history: [],
      files: { root: '/tmp/workspace', rootExists: true, truncated: false, count: 0, items: [] },
      attachments: [],
      actors: [],
      runtime: { processing: false },
      collaboration: { objective: 'Audit release', status: 'blocked', phase: 'review', steps: [] },
      wakeRequests: [{ id: 'wake-1', status: 'pending', agent_name: 'Researcher' }],
    });

    expect(result.html).not.toContain('data-kstar-review');
    expect(result.html).not.toContain('data-wake-decision');
  });

  it('still references the legacy Agent Activity implementation while collaboration work is in progress', async () => {
    const source = fs.readFileSync(path.join(__dirname, '../../src/renderer/modules/conversation-info.js'), 'utf8');

    expect(source).toContain('conversation_info.agent_activity.empty');
    expect(source).toContain('Agent Activity');
  });
});

describe('ConversationInfo live agent activity refresh', () => {
  it('refreshes the open collaboration drawer after a newly joined agent appears', async () => {
    const snapshot: any = {
      activeTab: 'collaboration',
      history: [],
      files: { root: '/tmp/workspace', rootExists: true, truncated: false, count: 0, items: [] },
      actors: [{ kind: 'commander', id: 'commander', name: 'Commander' }],
      runtime: { processing: false, in_flight: [], active_turns: [] },
      collaboration: null,
    };
    const result = await renderFilesResult(snapshot, async (context) => {
      snapshot.actors = [
        ...snapshot.actors,
        { kind: 'agent', id: 'hermes', name: 'Hermes' },
      ];
      await context.window.ConversationInfo.refreshAgentActivity('c1');
    });

    expect(result.html).toContain('Hermes');
    expect(result.html).toContain('<strong>2</strong>');
  });
});

describe('ConversationInfo P3394 Protocol Inspector', () => {
  it('defines the run-context proof section in the renderer source', () => {
    const source = fs.readFileSync(path.join(__dirname, '../../src/renderer/modules/conversation-info.js'), 'utf8');

    // 9.1 框架：证明（proof）能力由「本次携带」的 ContextReuseReceipt 呈现
    // （receipt_view 按钮 + receipt 明细渲染）。旧 run_context.proof 段已随
    // 五段重构移除，locale 残留 key 不再被引用。
    expect(source).toContain('conversation_info.carried.receipt_view');
    expect(source).toContain('_renderReceiptDetailHtml');
    expect(source).not.toContain('conversation_info.run_context.proof');
  });

  it('loads protocol events through the per-conversation API route', async () => {
    const result = await renderFilesResult({
      activeTab: 'protocol',
      history: [],
      files: { root: '/tmp/workspace', rootExists: true, truncated: false, count: 0, items: [] },
      protocolEvents: [],
    });

    expect(result.urls).toContain('/api/conversations/c1/protocol-events');
  });


  it('accepts the IPC shim protocol_events response shape from the backend', async () => {
    const result = await renderFilesResult({
      activeTab: 'protocol',
      history: [],
      files: { root: '/tmp/workspace', rootExists: true, truncated: false, count: 0, items: [] },
      protocolResponse: {
        ok: true,
        protocol_events: [
          { message_id: 'msg-1', agent_id: 'agent-writer', data: { ok: true, role: 'cogseed_core' } },
        ],
      },
    });

    expect(result.counts.protocol).toBe('1');
    expect(result.html).toContain('agent-writer');
  });

  it('renders protocol summary, filters, and expandable event details', async () => {
    const result = await renderFilesResult({
      activeTab: 'protocol',
      history: [],
      files: { root: '/tmp/workspace', rootExists: true, truncated: false, count: 0, items: [] },
      protocolEvents: [
        {
          conversation_id: 'c1',
          message_id: 'msg-1',
          agent_id: 'agent-writer',
          turn_id: 'turn-1',
          index: 0,
          data: {
            ok: true,
            role: 'cogseed_core',
            runtime_kind: 'in_process',
            relationship: 'peer',
            speech_act: 'delegate',
            message_type: 'agent.handle_message.delegate',
            correlation_id: 'corr-1',
            canonical_session_id: 'c1',
            session_role: 'owner_capable',
            uses_mate_skills: true,
          },
        },
        {
          conversation_id: 'c1',
          message_id: 'msg-2',
          agent_id: 'agent-codex',
          turn_id: 'turn-2',
          index: 0,
          data: {
            ok: false,
            role: 'external_expert',
            runtime_kind: 'cli',
            relationship: 'client',
            speech_act: 'request',
            message_type: 'agent.error',
            correlation_id: 'corr-2',
            canonical_session_id: 'c1',
            session_role: 'participant_only',
            uses_mate_skills: false,
            error: 'speech_act_denied',
            detail: 'configure is not allowed',
          },
        },
      ],
    });

    expect(result.counts.protocol).toBe('2');
    expect(result.html).toContain('Protocol Inspector');
    expect(result.html).toContain('data-protocol-filter="agent"');
    expect(result.html).toContain('data-protocol-filter="role"');
    expect(result.html).toContain('data-protocol-filter="result"');
    expect(result.html).toContain('agent-writer');
    expect(result.html).toContain('agent-codex');
    expect(result.html).toContain('CogSeed Core');
    expect(result.html).toContain('External Expert');
    expect(result.html).toContain('Success');
    expect(result.html).toContain('Error');
    expect(result.html).toContain('corr-1');
    expect(result.html).toContain('participant_only');
    expect(result.html).toContain('configure is not allowed');
  });

  it('filters protocol events by agent, role, and result without reloading', async () => {
    const result = await renderFilesResult({
      activeTab: 'protocol',
      history: [],
      files: { root: '/tmp/workspace', rootExists: true, truncated: false, count: 0, items: [] },
      protocolEvents: [
        { message_id: 'msg-1', agent_id: 'agent-writer', data: { ok: true, role: 'cogseed_core', runtime_kind: 'in_process' } },
        { message_id: 'msg-2', agent_id: 'agent-codex', data: { ok: false, role: 'external_expert', runtime_kind: 'cli', error: 'failed' } },
        { message_id: 'msg-3', agent_id: 'agent-reviewer', data: { ok: true, role: 'cogseed_core', runtime_kind: 'in_process' } },
      ],
    }, async (context) => {
      context.window.ConversationInfo.setProtocolFilters({ agent: 'agent-codex', role: 'external_expert', result: 'error' });
    });

    expect(result.html).toContain('agent-codex');
    expect(result.html).not.toContain('<div class="conversation-info-protocol-agent">agent-writer</div>');
    expect(result.html).not.toContain('<div class="conversation-info-protocol-agent">agent-reviewer</div>');
  });

  it('renders protocol empty and filtered-empty states', async () => {
    const empty = await renderFilesResult({
      activeTab: 'protocol',
      history: [],
      files: { root: '/tmp/workspace', rootExists: true, truncated: false, count: 0, items: [] },
      protocolEvents: [],
    });
    expect(empty.html).toContain('No P3394 protocol events yet.');
    expect(empty.html).toContain('data-protocol-refresh');

    const filtered = await renderFilesResult({
      activeTab: 'protocol',
      history: [],
      files: { root: '/tmp/workspace', rootExists: true, truncated: false, count: 0, items: [] },
      protocolEvents: [{ message_id: 'msg-1', agent_id: 'agent-writer', data: { ok: true, role: 'cogseed_core' } }],
    }, async (context) => {
      context.window.ConversationInfo.setProtocolFilters({ result: 'error' });
    });
    expect(filtered.html).toContain('No protocol events match the current filters.');
  });

  it('renders a retryable protocol load failure separately from the empty state', async () => {
    const result = await renderFilesResult({
      activeTab: 'protocol',
      history: [],
      files: { root: '/tmp/workspace', rootExists: true, truncated: false, count: 0, items: [] },
      protocolError: 'protocol service unavailable',
    });

    expect(result.html).toContain('Could not load protocol events');
    expect(result.html).toContain('protocol service unavailable');
    expect(result.html).toContain('data-protocol-refresh');
  });

  it('defines Protocol Inspector locale strings for supported renderer languages', () => {
    for (const locale of ['en', 'zh', 'ja', 'pt']) {
      const data = JSON.parse(fs.readFileSync(path.join(__dirname, `../../src/renderer/locales/${locale}.json`), 'utf8'));
      expect(data['conversation_info.tab_protocol']).toBeTruthy();
      expect(data['conversation_info.protocol.title']).toBeTruthy();
      expect(data['conversation_info.protocol.filter_all_results']).toBeTruthy();
    }
  });
});

describe('ConversationInfo files tab', () => {
  it('renders the live workspace file listing and drops stale produced files under that root', async () => {
    const html = await renderFilesHtml({
      history: [
        { produced: ['/tmp/workspace/deleted.md', '/tmp/outside.md'] },
      ],
      files: {
        root: '/tmp/workspace',
        rootExists: true,
        truncated: false,
        count: 1,
        items: [
          {
            path: '/tmp/workspace/batch/skill_large-batch.md',
            relPath: 'batch/skill_large-batch.md',
            name: 'skill_large-batch.md',
            bytes: 12,
            mtime: 1700000000000,
          },
        ],
      },
    });

    expect(html).toContain('batch');
    expect(html).toContain('skill_large-batch.md');
    expect(html).toContain('/tmp/outside.md');
    expect(html).not.toContain('deleted.md');
    expect(html).toContain('draggable="true"');
    expect(html).toContain('conversation-info-file-menu-btn');
    expect(html).toContain('data-entry-kind="dir"');
    expect(html).toContain('data-entry-kind="text"');
    // 9.1 框架：来源区并入「本次携带」（carried 五段），files 区不再有
    // data-rc-section 标记；工作区 section 标题用 fallback 文案渲染。
    expect(html).toContain('工作区');
  });

  it('marks unsupported workspace files distinctly for Library menu filtering', async () => {
    const html = await renderFilesHtml({
      history: [],
      files: {
        root: '/tmp/workspace',
        rootExists: true,
        truncated: false,
        count: 3,
        items: [
          { path: '/tmp/workspace/archive.zip', relPath: 'archive.zip', name: 'archive.zip', bytes: 10, mtime: 1700000000000 },
          { path: '/tmp/workspace/slides.pptx', relPath: 'slides.pptx', name: 'slides.pptx', bytes: 10, mtime: 1700000000000 },
          { path: '/tmp/workspace/movie.mp4', relPath: 'movie.mp4', name: 'movie.mp4', bytes: 10, mtime: 1700000000000 },
        ],
      },
    });

    expect(html).toContain('data-entry-name="archive.zip"');
    expect(html).toContain('data-entry-kind="unsupported"');
    expect(html).toContain('data-entry-kind="presentation"');
    expect(html).toContain('data-entry-kind="video"');
  });

  it('refreshes the files tab without reloading the whole side panel', async () => {
    const snapshot = {
      history: [] as any[],
      files: {
        root: '/tmp/workspace',
        rootExists: true,
        truncated: false,
        count: 1,
        items: [
          {
            path: '/tmp/workspace/old.txt',
            relPath: 'old.txt',
            name: 'old.txt',
            bytes: 4,
            mtime: 1700000000000,
          },
        ],
      },
    };
    const html = await renderFilesHtml(snapshot, async (context) => {
      snapshot.files = {
        root: '/tmp/workspace',
        rootExists: true,
        truncated: false,
        count: 1,
        items: [
          {
            path: '/tmp/workspace/new.txt',
            relPath: 'new.txt',
            name: 'new.txt',
            bytes: 8,
            mtime: 1700000001000,
          },
        ],
      };
      await context.window.ConversationInfo.refreshFiles('c1', { silent: true });
    });

    expect(html).toContain('new.txt');
    expect(html).not.toContain('old.txt');
  });

  it('clears file loading when a silent refresh supersedes a visible refresh', async () => {
    const snapshot = {
      history: [] as any[],
      files: {
        root: '/tmp/workspace',
        rootExists: true,
        truncated: false,
        count: 1,
        items: [
          {
            path: '/tmp/workspace/old.txt',
            relPath: 'old.txt',
            name: 'old.txt',
            bytes: 4,
            mtime: 1700000000000,
          },
        ],
      },
    };
    const html = await renderFilesHtml(snapshot, async (context) => {
      let fetchCount = 0;
      context.apiFetch = async (url: string) => {
        fetchCount += 1;
        const slowVisibleRefresh = fetchCount <= 1;
        const payload = url.includes('/history')
          ? { ok: true, conversation: { title: 'Current title' }, history: [] }
          : {
              ok: true,
              root: '/tmp/workspace',
              rootExists: true,
              truncated: false,
              count: 1,
              items: [
                {
                  path: slowVisibleRefresh ? '/tmp/workspace/old.txt' : '/tmp/workspace/new.txt',
                  relPath: slowVisibleRefresh ? 'old.txt' : 'new.txt',
                  name: slowVisibleRefresh ? 'old.txt' : 'new.txt',
                  bytes: slowVisibleRefresh ? 4 : 8,
                  mtime: slowVisibleRefresh ? 1700000000000 : 1700000001000,
                },
              ],
            };
        const response = { json: async () => payload };
        if (!slowVisibleRefresh) return response;
        return new Promise((resolve) => setTimeout(() => resolve(response), 25));
      };

      const visibleRefresh = context.window.ConversationInfo.refreshFiles('c1');
      expect(context.document.getElementById('conversation-info-body').innerHTML).toContain('Loading');
      await context.window.ConversationInfo.refreshFiles('c1', { silent: true });
      await visibleRefresh;
    });

    expect(html).toContain('new.txt');
    expect(html).not.toContain('Loading');
  });

  it('shows a file that is both produced and in workspace in both sections, with a produced tag', async () => {
    const result = await renderFilesResult({
      history: [
        { produced: ['/tmp/workspace/calc.html'] },
      ],
      files: {
        root: '/tmp/workspace',
        rootExists: true,
        truncated: false,
        count: 1,
        items: [
          {
            path: '/tmp/workspace/calc.html',
            relPath: 'calc.html',
            name: 'calc.html',
            bytes: 42,
            mtime: 1700000000000,
          },
        ],
      },
    });

    // 产物会同时出现在「产出」和「工作区」两个区块（各一条 data-file-path）。
    expect((result.html.match(/data-file-path=/g) || []).length).toBe(2);
    // 工作区里的产物带「产出」标记。
    expect(result.html).toContain('conversation-info-file-produced-tag');
    expect(result.counts.files).toBe('1');
  });

  it('does not show internal attachment kind labels in the attachment row meta', async () => {
    const html = await renderFilesHtml({
      activeTab: 'attachments',
      history: [],
      files: { root: '/tmp/workspace', rootExists: true, truncated: false, count: 0, items: [] },
      attachments: [
        {
          name: 'grades.xlsx',
          displayName: '初中几何成绩下滑-沟通准备.xlsx',
          kind: 'spreadsheet',
          bytes: 0,
          mtime: Math.floor(new Date('2026-06-23T14:46:00Z').getTime() / 1000),
        },
      ],
    });

    expect(html).toContain('初中几何成绩下滑-沟通准备.xlsx');
    expect(html).toContain('XLS');
    expect(html).not.toContain('spreadsheet');
  });

  // ── 9.1 会话区域统一框架 · 右侧「运行上下文」──
  it('defines the run-context context section in the renderer source', () => {
    const source = fs.readFileSync(path.join(__dirname, '../../src/renderer/modules/conversation-info.js'), 'utf8');

    // 9.1 框架：Context 段并入「本次携带」五段（_renderCarried 的 resume 区块）。
    expect(source).toContain('conversation_info.carried.resume_title');
    expect(source).toContain('_renderCarried');
  });

  it('renders the carried empty state without executions', async () => {
    const result = await renderFilesResult({
      activeTab: 'carried',
      history: [],
      files: { root: '/tmp/workspace', rootExists: true, truncated: false, count: 0, items: [] },
      attachments: [],
      executions: [],
    });

    expect(result.html).toContain('本会话暂无执行记录。');
    expect(result.html).not.toContain('conversation-info-carried-run');
  });

  it('renders real execution records with status and executor names', async () => {
    const result = await renderFilesResult({
      activeTab: 'carried',
      history: [],
      files: { root: '/tmp/workspace', rootExists: true, truncated: false, count: 0, items: [] },
      attachments: [],
      executions: [
        {
          executionId: 'ex-1',
          conversationId: 'c1',
          kind: 'core-agent',
          status: 'running',
          boundary: 'real',
          permissionMode: 'all_files_approval',
          artifactIds: ['a1', 'a2'],
          startedAt: '2026-08-15T10:00:00Z',
          receiptId: 'r-1',
        },
        {
          executionId: 'ex-2',
          conversationId: 'c1',
          kind: 'codex',
          status: 'completed',
          boundary: 'degraded',
          permissionMode: 'ask',
          artifactIds: [],
          startedAt: '2026-08-15T09:00:00Z',
        },
      ],
    });

    // 执行方按 kind 映射为可读名（9.1 框架：core-agent → Commander）
    expect(result.html).toContain('Commander');
    expect(result.html).toContain('Codex');
    expect(result.html).toContain('运行中');
    expect(result.html).toContain('已完成');
    // 权限用户语言：最近一次执行 all_files_approval → 常规；不显示原文
    expect(result.html).toContain('常规');
    expect(result.html).not.toContain('all_files_approval');
    expect(result.html).not.toContain('executionId');
    // 边界：real → 「真实」，degraded → 「降级」（9.1 实现显示全部边界）
    expect(result.html).toContain('真实');
    expect(result.html).toContain('降级');
    expect(result.html).toContain('2 个产物');
    expect(result.html).toContain('查看回执');
    expect(result.html).not.toContain('本会话暂无执行记录');
    // 内部 ID 不直接暴露（data 属性仅作内部机制，不视为可见文本）
    expect(result.html).not.toContain('a1');
    expect(result.html).not.toContain('artifactIds');
  });

  it('masks internal session ids in the source name', async () => {
    const result = await renderFilesResult({
      activeTab: 'carried',
      history: [],
      files: { root: '/tmp/workspace', rootExists: true, truncated: false, count: 0, items: [] },
      attachments: [],
      conversationTitle: 'Lark · oc_15f99db2d577faa78f79bf2113ab88d3',
      executions: [
        {
          executionId: 'ex-1',
          conversationId: 'c1',
          kind: 'core-agent',
          status: 'completed',
          boundary: 'real',
          permissionMode: 'all_files_approval',
          artifactIds: [],
          startedAt: '2026-08-15T10:00:00Z',
        },
      ],
    });

    expect(result.html).toContain('Lark');
    expect(result.html).not.toContain('oc_15f99db2d577faa78f79bf2113ab88d3');
  });

  it('expands a ContextReuseReceipt detail when the receipt toggle is clicked', async () => {
    const result = await renderFilesResult({
      activeTab: 'carried',
      history: [],
      files: { root: '/tmp/workspace', rootExists: true, truncated: false, count: 0, items: [] },
      attachments: [],
      executions: [
        {
          executionId: 'ex-1',
          conversationId: 'c1',
          kind: 'core-agent',
          status: 'completed',
          boundary: 'real',
          permissionMode: 'read-only',
          artifactIds: [],
          startedAt: '2026-08-15T10:00:00Z',
          receiptId: 'r-1',
        },
      ],
      receipts: {
        'ex-1': {
          sourceSessionId: 'src-9',
          targetSessionId: 'c1',
          reusedRefs: ['asset-a', 'asset-b'],
          omittedRefs: ['asset-c'],
          permissionMode: 'read-only',
          boundary: 'real',
          status: 'completed',
        },
      },
    }, async (context) => {
      const container = { hidden: true, dataset: {}, innerHTML: '' };
      const runEl = { querySelector: () => container };
      const toggle = {
        dataset: { receiptExecutionId: 'ex-1' },
        disabled: false,
        textContent: '',
        closest(selector: string) {
          if (selector === '.conversation-info-carried-run') return runEl;
          if (selector === '[data-receipt-execution-id]') return this;
          return null;
        },
      };
      await context.document.getElementById('conversation-info-body').onclick({
        target: toggle,
        preventDefault() {},
        stopPropagation() {},
      });
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(container.innerHTML).toContain('src-9');
      expect(container.innerHTML).toContain('asset-a · asset-b');
      expect(container.innerHTML).toContain('只读');
    });
  });

  // ── specs/019 会话侧衔接：头部认知衔接行 ─────────────────────────────
  describe('chat cognition strip (specs/019)', () => {
    const baseFiles = { root: '/tmp/workspace', rootExists: true, truncated: false, count: 0, items: [] };

    it('有已保存内容与待处理建议：行出现、措辞区分两种状态并说明计数范围', async () => {
      const result = await renderFilesResult({
        history: [],
        files: baseFiles,
        attachments: [],
        candidates: [
          { id: 'cand-ok', status: 'confirmed', judgment: '已确认的一条', suggestedType: 'personal', sourceRefs: [{ kind: 'conversation', id: 'c1' }] },
          { id: 'cand-wait', status: 'pending_review', judgment: '待确认的一条', suggestedType: 'rule', sourceRefs: [{ kind: 'conversation', id: 'c1' }] },
          { id: 'cand-other', status: 'pending_review', judgment: '别的会话', suggestedType: 'rule', sourceRefs: [{ kind: 'conversation', id: 'c2' }] },
        ],
        assets: [],
      } as any);
      expect(result.cognitionStrip.hidden).toBe(false);
      expect(result.cognitionStrip.html).toContain('已沉淀 1 条认知');
      expect(result.cognitionStrip.html).toContain('待处理 1 条');
      // 未确认候选不得说成「已保存」：两个状态分开说明。
      expect(result.cognitionStrip.html).not.toContain('已沉淀 2');
      expect(result.cognitionStrip.html).toContain('data-cognition-strip-goto');
      expect(result.cognitionStrip.html).toContain('ui-button--ghost');
      expect(result.cognitionStrip.html).toContain('chat-cognition-strip-goto');
      expect(result.cognitionStrip.html).toContain('ui-icon-button');
    });

    it('relationRefs 关联的正式资产计入已保存数量；与抽屉 tab 同一计数（同屏一致）', async () => {
      const result = await renderFilesResult({
        history: [],
        files: baseFiles,
        attachments: [],
        candidates: [],
        assets: [
          { id: 'aa-1', category: 'rule', title: '从本会话沉淀的资产', relationRefs: [{ type: 'conversation', id: 'c1' }] },
          { id: 'aa-2', category: 'rule', title: '别的会话的资产', relationRefs: [{ type: 'conversation', id: 'c2' }] },
        ],
      } as any);
      expect(result.cognitionStrip.html).toContain('已沉淀 1 条认知');
      expect(result.cognitionStrip.html).not.toContain('aa-2');
      // 抽屉「认知资产」段的已保存内容与头部计数使用同一结果。
      expect(result.html).toContain('已保存资产');
    });

    it('N=M=0：整行不出现（硬口径 2）', async () => {
      const result = await renderFilesResult({
        history: [],
        files: baseFiles,
        attachments: [],
        candidates: [
          { id: 'cand-rej', status: 'rejected', judgment: '被拒的一条', suggestedType: 'rule', sourceRefs: [{ kind: 'conversation', id: 'c1' }] },
        ],
        assets: [],
      } as any);
      expect(result.cognitionStrip.hidden).toBe(true);
      expect(result.cognitionStrip.html).toBe('');
    });

    it('只有待处理建议：显示会话范围及稍后处理计数，不说成已保存', async () => {
      const result = await renderFilesResult({
        history: [],
        files: baseFiles,
        attachments: [],
        candidates: [
          { id: 'cand-only', status: 'deferred', judgment: '稍后的一条', suggestedType: 'rule', sourceRefs: [{ kind: 'conversation', id: 'c1' }] },
        ],
        assets: [],
      } as any);
      expect(result.cognitionStrip.hidden).toBe(false);
      expect(result.cognitionStrip.html).toContain('待处理 1 条');
      expect(result.cognitionStrip.html).not.toContain('已沉淀');
    });

    it('读取失败不谎报空态：认知资产段说「读不到」，衔接行不出现（迭代轮 5 三态）', async () => {
      const result = await renderFilesResult({
        history: [],
        files: baseFiles,
        attachments: [],
        candidates: [],
        assets: [],
        cognitionAssetsFail: true,
      } as any);
      expect(result.html).toContain('认知数据暂时读不到');
      expect(result.html).not.toContain('还没有保存认知信息');
      expect(result.cognitionStrip.hidden).toBe(true);
    });

    it('不开抽屉也有行：bind 的后台轻量加载独立于 _open（019 实现期缺陷的钉子）', async () => {
      const result = await renderFilesResult({
        history: [],
        files: baseFiles,
        attachments: [],
        candidates: [
          { id: 'cand-x', status: 'confirmed', judgment: '已确认的一条', suggestedType: 'personal', sourceRefs: [{ kind: 'conversation', id: 'c1' }] },
        ],
        assets: [],
        panelClosed: true,
      } as any);
      // panelClosed=true 会点掉抽屉，但衔接行的数据来自 bind 的后台通道。
      expect(result.cognitionStrip.hidden).toBe(false);
      expect(result.cognitionStrip.html).toContain('已沉淀 1 条认知');
    });

    it('「去待我处理」→ 调 openCognitionReview 跳认知面板待我处理页（R4 拍板项 #6）', async () => {
      let reviewCalls = 0;
      const result = await renderFilesResult({
        history: [],
        files: baseFiles,
        attachments: [],
        candidates: [
          { id: 'cand-w2', status: 'pending_review', judgment: '待确认', suggestedType: 'rule', sourceRefs: [{ kind: 'conversation', id: 'c1' }] },
        ],
        assets: [],
        panelClosed: true,
      } as any, async (context: any) => {
        // 认知面板的跳转入口由 cognition-assets/core.js 暴露（真机在
        // window.openCognitionReview）；此处注入替身验证接线。
        context.window.openCognitionReview = () => { reviewCalls += 1; return true; };
        const strip = context.document.getElementById('chat-cognition-strip');
        // 等衔接行真渲染出来（数据加载完成）再点，避免点在 Loading 态上。
        for (let i = 0; i < 50 && !strip.innerHTML; i += 1) await new Promise((r) => setTimeout(r, 20));
        strip.onclick({
          target: { closest: (sel: string) => (String(sel).includes('cognition-strip-goto') ? {} : null) },
          preventDefault() {},
          stopPropagation() {},
        });
        await new Promise((r) => setTimeout(r, 30));
      });
      expect(reviewCalls).toBe(1);
      // 面板保持关闭：去向换成「待我处理」后，点击不再回退打开抽屉的
      // 认知资产 tab（openAndSetTab 会 _setOpen(true)，若走了回退面板会被
      // 重新打开——panelHidden=false 即回退被误触）。
      expect(result.panelHidden).toBe(true);
    });

    it('认知面板入口不可用（加载失败）→ 回退旧落点：打开抽屉认知资产 tab', async () => {
      const result = await renderFilesResult({
        history: [],
        files: baseFiles,
        attachments: [],
        candidates: [
          { id: 'cand-w3', status: 'pending_review', judgment: '待确认', suggestedType: 'rule', sourceRefs: [{ kind: 'conversation', id: 'c1' }] },
        ],
        assets: [],
        panelClosed: true,
      } as any, async (context: any) => {
        const strip = context.document.getElementById('chat-cognition-strip');
        for (let i = 0; i < 50 && !strip.innerHTML; i += 1) await new Promise((r) => setTimeout(r, 20));
        strip.onclick({
          target: { closest: (sel: string) => (String(sel).includes('cognition-strip-goto') ? {} : null) },
          preventDefault() {},
          stopPropagation() {},
        });
        await new Promise((r) => setTimeout(r, 30));
      });
      expect(result.panelHidden).toBe(false);
      expect(result.html).toContain('data-run-context-tab="assets"');
      expect(result.html.match(/is-active[^>]*data-run-context-tab="assets"|data-run-context-tab="assets"[^>]*is-active/)).toBeTruthy();
    });

    it('点叉关闭：本会话不再显示，偏好记本机 localStorage（方案 A）', async () => {
      const store = new Map<string, string>();
      const result = await renderFilesResult({
        history: [],
        files: baseFiles,
        attachments: [],
        candidates: [
          { id: 'cand-x', status: 'pending_review', judgment: '待确认', suggestedType: 'rule', sourceRefs: [{ kind: 'conversation', id: 'c1' }] },
        ],
        assets: [],
      } as any, async (context: any) => {
        // 注入 localStorage 替身：关闭实现按「本机偏好」读写（同真机语义）。
        context.localStorage = {
          getItem: (k: string) => (store.has(k) ? store.get(k)! : null),
          setItem: (k: string, v: string) => { store.set(k, String(v)); },
        };
        const strip = context.document.getElementById('chat-cognition-strip');
        // 等衔接行真渲染出来（数据加载完成）再点，避免点在 Loading 态上。
        for (let i = 0; i < 50 && !strip.innerHTML; i += 1) await new Promise((r) => setTimeout(r, 20));
        expect(strip.hidden).toBe(false);
        strip.onclick({
          target: { closest: (sel: string) => (String(sel).includes('cognition-strip-dismiss') ? {} : null) },
          preventDefault() {},
          stopPropagation() {},
        });
        await new Promise((r) => setTimeout(r, 30));
      });
      // 立即隐藏 + 偏好落盘（键按会话隔离，值='1'）。
      expect(result.cognitionStrip.hidden).toBe(true);
      expect(result.cognitionStrip.html).toBe('');
      const dismissKeys = [...store.entries()].filter(([k, v]) => k.includes('cognition-strip.dismissed') && v === '1');
      expect(dismissKeys).toHaveLength(1);
      expect(dismissKeys[0][0]).toContain('c1');
    });
  });
});


// W2: exercise the public panel and IPC boundary, including source failures.
const nativeTask = (over: any = {}) => ({
  taskId: 'cogseed-task-59b11a416384', rootTaskId: 'cogseed-task-59b11a416384',
  executionId: 'cogseed-exec-741d199fd9d2', conversationId: 'c1',
  agentId: 'ecc7d75d6355', status: 'completed', title: 'Acceptance 1128',
  executionKind: 'cogseed-native', sourceKind: 'agent-conversation',
  createdAt: '2026-11-28T00:00:00Z', updatedAt: '2026-11-28T00:01:00Z',
  outputs: [], children: [], ...over,
});
const nativePage = (roots = [nativeTask()], more?: number) => ({
  conversationId: 'c1', roots, tasks: roots.flatMap(row => [row, ...row.children]),
  ...(more === undefined ? {} : { nextRootOffset: more }),
});
const panelSnapshot = (over: any = {}) => ({ history: [], files: { items: [] },
  actors: [{ id: 'ecc7d75d6355', name: 'Acceptance assistant' }],
  nativeProjection: nativePage(), nativeDetail: { collaboration: {
    task: nativeTask(), tasks: [nativeTask()], actors: [], timeline: [],
  } }, ...over });
const panelClick = (ctx: any, selector: string) => ctx.document.getElementById('conversation-info-body').onclick({
  target: { closest: (value: string) => value === selector ? {} : null }, preventDefault() {}, stopPropagation() {},
});
const tick = () => new Promise(resolve => setTimeout(resolve, 10));

describe('native task details (W2)', () => {
  it('cold-opens a completed native task without inventing receipts, tools or permissions', async () => {
    const calls: string[] = [];
    const result = await renderFilesResult(panelSnapshot({ invokeHook: (channel: string) => { calls.push(channel); } }));
    expect(result.html).toContain('Acceptance 1128');
    expect(result.html).toContain('Acceptance assistant');
    expect(result.html).toContain('已完成');
    expect(result.html).toContain('原生任务');
    expect(result.html).toContain('暂无可用的工具或文件证据');
    expect(result.html).not.toContain('本会话暂无执行记录');
    expect(result.html).not.toContain('只读 ·');
    expect(result.html).not.toContain('data-receipt-execution-id');
    expect(calls).toContain('cogseed.session.read');
    expect(calls).not.toContain('p3394.contextReuseReceipt.read');
  });

  it.each(['cogseed.task.conversation', 'p3394.execution.list', 'cogseed.session.read'])('distinguishes %s failure and recovers through refresh', async channel => {
    let broken = true;
    const result = await renderFilesResult(panelSnapshot({ invokeHook: (name: string) => {
      if (broken && name === channel) return Promise.reject(new Error('private failure payload'));
    } }), async ctx => {
      const html = ctx.document.getElementById('conversation-info-body').innerHTML;
      expect(html).toContain('部分执行明细暂时无法读取');
      expect(html).not.toContain('本会话暂无执行记录');
      expect(html).not.toContain('private failure payload');
      if (channel !== 'cogseed.task.conversation') expect(html).toContain('已完成');
      broken = false;
      await ctx.window.ConversationInfo.refreshExecutions('c1');
    });
    expect(result.html).toContain('Acceptance 1128');
    expect(result.html).not.toContain('部分执行明细暂时无法读取');
  });

  it('counts roots once, groups descendants, and joins receipts only with stable ids', async () => {
    const child = nativeTask({ taskId: 'child', rootTaskId: nativeTask().taskId, executionId: 'child-exec', title: 'Child work' });
    const result = await renderFilesResult(panelSnapshot({ nativeProjection: nativePage([nativeTask({ children: [child] })]),
      executions: [
        { conversationId: 'c1', executionId: nativeTask().executionId, receiptId: 'receipt-a', status: 'completed' },
        { conversationId: 'c1', executionId: 'unrelated', agentId: 'ecc7d75d6355', status: 'completed', kind: 'codex' },
        { conversationId: 'other', executionId: 'foreign', status: 'failed' },
      ] }));
    expect(result.html).toContain('共 2 次运行'); // native root + unjoined CLI, never child
    expect(result.html).toContain('Child work');
    expect(result.html.match(/Acceptance 1128/g)).toHaveLength(1);
    expect(result.html).toContain('data-receipt-execution-id="cogseed-exec-741d199fd9d2"');
    expect(result.html).not.toContain('data-receipt-execution-id="cogseed-task-');
    expect(result.html).toContain('CLI');
  });

  it('loads older root pages using the provided rootOffset and preserves earlier roots', async () => {
    const roots = Array.from({ length: 20 }, (_, i) => nativeTask({ taskId: 'root-' + i, rootTaskId: 'root-' + i, executionId: undefined, title: 'Root ' + i }));
    const offsets: number[] = [];
    const result = await renderFilesResult(panelSnapshot({ nativeProjection: nativePage(roots, 20), invokeHook: (channel: string, payload: any) => {
      if (channel === 'cogseed.task.conversation') {
        offsets.push(payload.rootOffset || 0);
        return payload.rootOffset === 20 ? nativePage([nativeTask({ title: 'Older root' })]) : nativePage(roots, 20);
      }
      if (channel === 'cogseed.session.read') return { collaboration: { task: roots[0], actors: [], tasks: roots } };
    } }), async ctx => {
      expect(ctx.document.getElementById('conversation-info-body').innerHTML).toContain('data-native-runs-more');
      panelClick(ctx, '[data-carried-runs-toggle]');
      panelClick(ctx, '[data-native-runs-more]');
      await tick();
    });
    expect(offsets).toEqual([0, 20]);
    expect(result.html).toContain('Older root');
    expect(result.html).toContain('Root 0');
    expect(result.html).not.toContain('data-native-runs-more');
  });

  it('honors a selected native task outside the first page via its session projection', async () => {
    const selected = nativeTask({ taskId: 'selected', rootTaskId: 'selected', title: 'Selected old task' });
    const result = await renderFilesResult(panelSnapshot({ selectedTaskId: 'selected', nativeDetail: {
      collaboration: { task: selected, tasks: [selected], actors: [] },
    } }));
    expect(result.html.indexOf('Selected old task')).toBeGreaterThan(-1);
    expect(result.html.indexOf('Selected old task')).toBeLessThan(result.html.indexOf('Acceptance 1128'));
  });

  it('rejects mismatched conversation projections and detail bindings', async () => {
    const result = await renderFilesResult(panelSnapshot({ nativeProjection: { ...nativePage(), conversationId: 'foreign' } }));
    expect(result.html).toContain('部分执行明细暂时无法读取');
    expect(result.html).not.toContain('Acceptance 1128');
    const detail = await renderFilesResult(panelSnapshot({ nativeDetail: { collaboration: {
      task: nativeTask({ conversationId: 'foreign' }), actors: [{ actorId: 'ecc7d75d6355', displayName: 'Foreign name' }],
    } } }));
    expect(detail.html).toContain('已完成');
    expect(detail.html).toContain('部分执行明细暂时无法读取');
    expect(detail.html).not.toContain('Foreign name');
  });

  it.each(['cid', 'account', 'request'])('ignores late responses after a %s boundary change', async boundary => {
    await renderFilesResult(panelSnapshot(), async ctx => {
      let release!: (value: any) => void;
      const original = ctx.window.cogseed.invoke;
      ctx.window.cogseed.invoke = (channel: string, payload: any) => channel === 'cogseed.task.conversation'
        ? new Promise(resolve => { release = resolve; }) : original(channel, payload);
      const pending = ctx.window.ConversationInfo.refreshExecutions('c1');
      await tick();
      if (boundary === 'cid') ctx.window.ConversationInfo.bind('c2');
      if (boundary === 'account') ctx.currentUserId = 'account-b';
      if (boundary === 'request') {
        ctx.window.cogseed.invoke = original;
        await ctx.window.ConversationInfo.refresh('c1');
      }
      const before = ctx.document.getElementById('conversation-info-body').innerHTML;
      release(nativePage([nativeTask({ title: 'Late task' })]));
      await pending;
      expect(ctx.document.getElementById('conversation-info-body').innerHTML).toBe(before);
    });
  });

  it('coalesces token bursts but eventually applies a terminal event inside the throttle window', async () => {
    let status = 'running';
    let reads = 0;
    const result = await renderFilesResult(panelSnapshot({ invokeHook: (channel: string) => {
      if (channel === 'cogseed.task.conversation') { reads++; return nativePage([nativeTask({ status })]); }
    } }), async ctx => {
      await ctx.window.ConversationInfo.refreshExecutions('c1');
      const afterFirst = reads;
      status = 'completed';
      const pending = Array.from({ length: 12 }, () => ctx.window.ConversationInfo.refreshExecutions('c1'));
      await Promise.all(pending);
      expect(reads - afterFirst).toBe(1);
    });
    expect(result.html).toContain('已完成');
  });
});


describe('native task evidence retention and dedupe (W2)', () => {
  it('does not count duplicated copies of a joined execution as another root', async () => {
    const record = { conversationId: 'c1', executionId: nativeTask().executionId, receiptId: 'r', status: 'completed' };
    const result = await renderFilesResult(panelSnapshot({ executions: [record, { ...record }] }));
    expect(result.html).toContain('共 1 次运行');
    expect(result.html.match(/data-receipt-execution-id=/g)).toHaveLength(1);
  });

  it('retains the last known native status during a failed refresh, then accepts a successful empty response', async () => {
    let mode = 'ready';
    const result = await renderFilesResult(panelSnapshot({ invokeHook: (channel: string) => {
      if (channel === 'cogseed.task.conversation' && mode === 'failed') return { ok: false };
      if (channel === 'cogseed.task.conversation' && mode === 'empty') return nativePage([]);
    } }), async ctx => {
      mode = 'failed';
      await ctx.window.ConversationInfo.refreshExecutions('c1');
      const body = ctx.document.getElementById('conversation-info-body');
      expect(body.innerHTML).toContain('Acceptance 1128');
      expect(body.innerHTML).toContain('已完成');
      expect(body.innerHTML).toContain('部分执行明细暂时无法读取');
      mode = 'empty';
      await ctx.window.ConversationInfo.refreshExecutions('c1');
    });
    expect(result.html).toContain('本会话暂无执行记录');
    expect(result.html).not.toContain('Acceptance 1128');
  });

  it('keeps a selected truncated descendant under its existing projection root', async () => {
    const root = nativeTask({ childrenTruncated: true });
    const selected = nativeTask({ taskId: 'selected-child', parentTaskId: root.taskId, title: 'Selected truncated child' });
    const result = await renderFilesResult(panelSnapshot({ selectedTaskId: selected.taskId, nativeProjection: nativePage([root]),
      nativeDetail: { collaboration: { task: selected, tasks: [root, selected], actors: [] } } }));
    expect(result.html).toContain('Selected truncated child');
    expect(result.html).toContain('共 1 次运行');
    expect(result.html).toContain('此视图已省略更多子任务');
  });

  it('rejects a foreign row even when the projection envelope matches this conversation', async () => {
    const result = await renderFilesResult(panelSnapshot({ nativeProjection: nativePage([nativeTask({ conversationId: 'foreign', title: 'Foreign row' })]) }));
    expect(result.html).toContain('部分执行明细暂时无法读取');
    expect(result.html).not.toContain('Foreign row');
  });

  it('uses positive tool/file evidence without treating collection failure as execution failure', async () => {
    const task = nativeTask({ outputs: [{ name: 'result.md', collection: { status: 'failed' } }] });
    const result = await renderFilesResult(panelSnapshot({ nativeProjection: nativePage([task]), nativeDetail: { collaboration: {
      task, tasks: [task], actors: [], timeline: [{ taskId: task.taskId, toolName: 'publish_outputs' }],
    } } }));
    expect(result.html).toContain('result.md');
    expect(result.html).toContain('publish_outputs');
    expect(result.html).toContain('已完成');
    expect(result.html).not.toContain('暂无可用的工具或文件证据');
  });
});


describe('W2 spec-review regressions', () => {
  it.each(['page-first', 'terminal-first'])('replays a queued terminal trigger across pagination (%s)', async order => {
    const running = nativeTask({ status: 'running' });
    const completed = nativeTask();
    const older = nativeTask({ taskId: 'older-root', rootTaskId: 'older-root', executionId: undefined, title: 'Preserved older task' });
    const deferred = () => { let resolve!: (value: any) => void; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; };
    const detailRead = deferred();
    const pageRead = deferred();
    let leadingReads = 0;
    let heldDetail = false;
    const result = await renderFilesResult(panelSnapshot({ nativeProjection: nativePage([running], 20) }), async ctx => {
      const original = ctx.window.cogseed.invoke;
      ctx.window.cogseed.invoke = (channel: string, payload: any) => {
        if (channel === 'cogseed.task.conversation') {
          if (payload.rootOffset === 20) return pageRead.promise;
          leadingReads++;
          return nativePage([leadingReads === 1 ? running : completed], 20);
        }
        if (channel === 'cogseed.session.read') {
          if (!heldDetail) { heldDetail = true; return detailRead.promise; }
          return { collaboration: { task: completed, tasks: [completed], actors: [] } };
        }
        return original(channel, payload);
      };
      const leading = ctx.window.ConversationInfo.refreshExecutions('c1');
      await tick();
      const trailing = ctx.window.ConversationInfo.refreshExecutions('c1');
      panelClick(ctx, '[data-native-runs-more]');
      // Advance only this VM's clock so the trailing window is due, without sleeping.
      ctx.Date = class extends Date { static now() { return Date.now() + 3000; } };
      const oldPage = nativePage([running, older]); // overlap from a shifted root page
      const oldDetail = { collaboration: { task: running, tasks: [running], actors: [] } };
      if (order === 'page-first') {
        pageRead.resolve(oldPage); await tick(); detailRead.resolve(oldDetail);
        await Promise.all([leading, trailing]);
      } else {
        detailRead.resolve(oldDetail); await Promise.all([leading, trailing]);
        pageRead.resolve(oldPage); await tick();
      }
      expect(leadingReads).toBe(2);
    });
    expect(result.html).toContain('Preserved older task');
    expect(result.html).toContain('共 2 次运行');
    expect(result.html).toContain('is-completed');
    expect(result.html).not.toContain('is-running');
  });

  it('replays the pending terminal trigger after a same-binding full refresh supersedes it', async () => {
    const running = nativeTask({ status: 'running' });
    let release!: (value: any) => void;
    let sourceReads = 0;
    let detailReads = 0;
    const result = await renderFilesResult(panelSnapshot({ nativeProjection: nativePage([running]) }), async ctx => {
      const original = ctx.window.cogseed.invoke;
      ctx.window.cogseed.invoke = (channel: string, payload: any) => {
        if (channel === 'cogseed.task.conversation') {
          sourceReads++;
          return nativePage([sourceReads < 3 ? running : nativeTask()]);
        }
        if (channel === 'cogseed.session.read') {
          if (++detailReads === 1) return new Promise(resolve => { release = resolve; });
          return { collaboration: { task: sourceReads < 3 ? running : nativeTask(), tasks: [], actors: [] } };
        }
        return original(channel, payload);
      };
      const leading = ctx.window.ConversationInfo.refreshExecutions('c1');
      await tick();
      const terminal = ctx.window.ConversationInfo.refreshExecutions('c1');
      await ctx.window.ConversationInfo.refresh('c1');
      ctx.Date = class extends Date { static now() { return Date.now() + 3000; } };
      release({ collaboration: { task: running, tasks: [running], actors: [] } });
      await Promise.all([leading, terminal]);
      expect(sourceReads).toBe(3);
    });
    expect(result.html).toContain('is-completed');
    expect(result.html).not.toContain('is-running');
  });

  it.each([undefined, 'real-receipt'])('preserves allowlisted joined execution facts with receipt %s', async receiptId => {
    const result = await renderFilesResult(panelSnapshot({ executions: [{
      conversationId: 'c1', executionId: nativeTask().executionId, receiptId,
      status: 'failed', title: 'Wrong execution title', agentId: 'Wrong execution actor',
      permissionMode: 'all_files_approval', boundary: 'real', artifactIds: ['one', 'two'],
    }] }));
    expect(result.html).toContain('权限 · 常规');
    expect(result.html).toContain('真实');
    expect(result.html).toContain('2 个产物');
    expect(result.html).toContain('本会话最近一次执行的权限模式：常规');
    expect(result.html).toContain('执行回执 / CLI');
    expect(result.html).not.toContain('未记录权限模式');
    expect(result.html).toContain('Acceptance 1128');
    expect(result.html).not.toContain('Wrong execution');
    expect(result.html).not.toContain('is-failed');
    expect(result.html).toContain('共 1 次运行');
    expect((result.html.match(/data-receipt-execution-id=/g) || []).length).toBe(receiptId ? 1 : 0);
  });

  it('recovers task facts and then true emptiness independently of a retained history error', async () => {
    const result = await renderFilesResult(panelSnapshot(), async ctx => {
      const fetch = ctx.apiFetch;
      ctx.apiFetch = (url: string) => url.includes('/history') ? Promise.reject(new Error('history-only failure')) : fetch(url);
      await ctx.window.ConversationInfo.refresh('c1');
      await ctx.window.ConversationInfo.refreshExecutions('c1');
      const body = ctx.document.getElementById('conversation-info-body');
      expect(body.innerHTML).toContain('会话历史暂时无法读取');
      expect(body.innerHTML).toContain('Acceptance 1128');
      expect(body.innerHTML).toContain('is-completed');
      const invoke = ctx.window.cogseed.invoke;
      ctx.window.cogseed.invoke = (channel: string, payload: any) => channel === 'cogseed.task.conversation' ? nativePage([]) : invoke(channel, payload);
      ctx.Date = class extends Date { static now() { return Date.now() + 3000; } };
      await ctx.window.ConversationInfo.refreshExecutions('c1');
    });
    expect(result.html).toContain('会话历史暂时无法读取');
    expect(result.html).toContain('本会话暂无执行记录');
    expect(result.html).not.toContain('Acceptance 1128');
  });
});


describe('W2 quality-review regressions', () => {
  it('reconciles fresh selected child status in an already cached older group without losing projection fields', async () => {
    const child = nativeTask({ taskId: 'cached-selected-child', rootTaskId: 'older-selected-root', parentTaskId: 'older-selected-root',
      executionId: 'selected-child-exec', status: 'running', title: 'Projection child title', outputs: [{ name: 'preserved-output.md' }] });
    const older = nativeTask({ taskId: 'older-selected-root', rootTaskId: 'older-selected-root', executionId: undefined,
      title: 'Projection older root', children: [child] });
    let done = false;
    const result = await renderFilesResult(panelSnapshot({ selectedTaskId: child.taskId, nativeProjection: nativePage([nativeTask()], 20),
      invokeHook: (channel: string, payload: any) => {
        if (channel === 'cogseed.task.conversation') return payload.rootOffset === 20 ? nativePage([older]) : nativePage([nativeTask()], 20);
        if (channel === 'cogseed.session.read') {
          const selected = done ? { ...child, status: 'completed', title: 'Generic session title', rootTaskId: undefined,
            parentTaskId: undefined, outputs: undefined, children: undefined } : child;
          return { collaboration: { task: selected, tasks: [older, selected], actors: [] } };
        }
      } }), async ctx => {
      panelClick(ctx, '[data-native-runs-more]'); await tick();
      const body = ctx.document.getElementById('conversation-info-body');
      const before = body.innerHTML.split('<div class="conversation-info-carried-run ').find((row: string) => row.includes('Projection child title'));
      expect(before).toMatch(/^is-running"/);
      done = true;
      await ctx.window.ConversationInfo.refreshExecutions('c1');
    });
    const row = result.html.split('<div class="conversation-info-carried-run ').find(value => value.includes('Projection child title'));
    expect(row).toMatch(/^is-completed"/);
    expect(result.html).toContain('preserved-output.md');
    expect(result.html).toContain('Projection older root');
    expect(result.html).toContain('协作子任务');
    expect(result.html).toContain('共 2 次运行');
    expect(result.html.match(/Projection child title/g)).toHaveLength(1);
    expect(result.html).not.toContain('Generic session title');
  });

  it.each(['completed', 'empty', 'unavailable'])('cold-opens independent task facts with history unavailable (%s)', async mode => {
    let taskReads = 0;
    let brokenNative = mode === 'unavailable';
    const snapshot = panelSnapshot({ historyError: true, invokeHook: (channel: string) => {
      if (channel === 'cogseed.task.conversation') {
        taskReads++;
        return brokenNative ? { ok: false } : mode === 'empty' ? nativePage([]) : nativePage();
      }
    } });
    const result = await renderFilesResult(snapshot, async ctx => {
      const html = ctx.document.getElementById('conversation-info-body').innerHTML;
      expect(taskReads).toBe(1); // the cold opening itself must carry the successful results
      expect(html).toContain('会话历史暂时无法读取');
      if (mode === 'completed') {
        expect(html).toContain('Acceptance 1128');
        expect(html).toContain('is-completed');
        expect(html).not.toContain('本会话暂无执行记录');
      } else if (mode === 'empty') {
        expect(html).toContain('本会话暂无执行记录');
        expect(html).not.toContain('部分执行明细暂时无法读取');
      } else {
        expect(html).toContain('部分执行明细暂时无法读取');
        expect(html).not.toContain('本会话暂无执行记录');
        brokenNative = false;
        await ctx.window.ConversationInfo.refreshExecutions('c1');
        expect(ctx.document.getElementById('conversation-info-body').innerHTML).toContain('Acceptance 1128');
        expect(ctx.document.getElementById('conversation-info-body').innerHTML).toContain('会话历史暂时无法读取');
      }
      snapshot.historyError = false;
      await ctx.window.ConversationInfo.refresh('c1');
    });
    expect(result.html).not.toContain('会话历史暂时无法读取');
    expect(result.html).not.toContain('部分执行明细暂时无法读取');
    if (mode !== 'empty') expect(result.html).toContain('Acceptance 1128');
  });
});


describe('W2 page/detail ownership regressions', () => {
  it.each(['completed', 'failed', 'running'])('keeps a fresh completed page row over prior running detail when new detail is %s', async outcome => {
    const child = nativeTask({ taskId: 'ownership-child', rootTaskId: 'ownership-root', parentTaskId: 'ownership-root',
      title: 'Page-owned child title', executionId: 'ownership-exec', status: 'running', outputs: [{ name: 'page-owned-output.md' }] });
    const root = nativeTask({ taskId: 'ownership-root', rootTaskId: 'ownership-root', title: 'Ownership root', children: [child] });
    let paging = false;
    const result = await renderFilesResult(panelSnapshot({ selectedTaskId: child.taskId, invokeHook: (channel: string, payload: any) => {
      if (channel === 'cogseed.task.conversation') return payload.rootOffset === 20
        ? nativePage([{ ...root, children: [{ ...child, status: 'completed' }] }]) : nativePage([nativeTask()], 20);
      if (channel === 'cogseed.session.read') {
        if (paging && outcome === 'failed') return { ok: false };
        return { collaboration: { task: { ...child, status: paging ? outcome : 'running' }, tasks: [root, child], actors: [] } };
      }
    } }), async ctx => {
      expect(ctx.document.getElementById('conversation-info-body').innerHTML).toContain('is-running');
      paging = true;
      panelClick(ctx, '[data-native-runs-more]'); await tick();
    });
    const row = result.html.split('<div class="conversation-info-carried-run ').find(value => value.includes('Page-owned child title'));
    expect(row).toMatch(/^is-completed"/);
    expect(result.html).toContain('page-owned-output.md');
    expect(result.html).toContain('共 2 次运行');
    expect(result.html.match(/Page-owned child title/g)).toHaveLength(1);
    if (outcome === 'failed') expect(result.html).toContain('部分执行明细暂时无法读取');
  });

  it('keeps the default focus task when pagination reads a different root page', async () => {
    const focus = nativeTask();
    const older = nativeTask({ taskId: 'different-older-root', rootTaskId: 'different-older-root', title: 'Different older root' });
    const detailIds: string[] = [];
    const result = await renderFilesResult(panelSnapshot({ invokeHook: (channel: string, payload: any) => {
      if (channel === 'cogseed.task.conversation') return payload.rootOffset === 20 ? nativePage([older]) : nativePage([focus], 20);
      if (channel === 'cogseed.session.read') {
        detailIds.push(payload.taskId);
        return { collaboration: { task: payload.taskId === focus.taskId ? focus : older, tasks: [focus, older], actors: [] } };
      }
    } }), async ctx => { panelClick(ctx, '[data-native-runs-more]'); await tick(); });
    expect(detailIds).toEqual([focus.taskId, focus.taskId]);
    expect(result.html).toContain('Different older root');
    expect(result.html).toContain('Acceptance 1128');
  });

  it('rejects late page detail as an authority over a newer terminal selected detail', async () => {
    const child = nativeTask({ taskId: 'late-page-child', rootTaskId: 'late-page-root', parentTaskId: 'late-page-root',
      title: 'Late-page selected child', status: 'running' });
    const root = nativeTask({ taskId: 'late-page-root', rootTaskId: 'late-page-root', children: [child] });
    let phase = 'open';
    let release!: (value: any) => void;
    const result = await renderFilesResult(panelSnapshot({ selectedTaskId: child.taskId, invokeHook: (channel: string, payload: any) => {
      if (channel === 'cogseed.task.conversation') return payload.rootOffset === 20 ? nativePage([root]) : nativePage([nativeTask()], 20);
      if (channel === 'cogseed.session.read') {
        if (phase === 'page') return new Promise(resolve => { release = resolve; });
        const selected = { ...child, status: phase === 'terminal' ? 'completed' : 'running' };
        return { collaboration: { task: selected, tasks: [root, selected], actors: [] } };
      }
    } }), async ctx => {
      phase = 'page'; panelClick(ctx, '[data-native-runs-more]'); await tick();
      phase = 'terminal'; await ctx.window.ConversationInfo.refreshExecutions('c1');
      release({ collaboration: { task: child, tasks: [root, child], actors: [] } }); await tick();
    });
    const row = result.html.split('<div class="conversation-info-carried-run ').find(value => value.includes('Late-page selected child'));
    expect(row).toMatch(/^is-completed"/);
    expect(result.html).toContain('共 2 次运行');
  });
});


describe('hosted personal current-run inspector', () => {
  it('keeps native cards unique and moves recorded execution, permission and context details to existing proof tab', async () => {
    const task = nativeTask();
    const result = await renderFilesResult(panelSnapshot({ executions: [{ conversationId: 'c1',
      taskId: task.taskId, executionId: task.executionId, status: 'completed', kind: 'codex',
      receiptId: 'recorded-receipt', contextId: 'private-context-id', permissionMode: 'read-only', startedAt: task.createdAt }] }), async ctx => {
      ctx.window.personalBotNavigation = { isHosted: () => true, infoVisibility() {} };
      const body = ctx.document.getElementById('chat-side-workbench-body');
      body.querySelectorAll = () => [{ dataset: { personalBotTaskId: task.taskId } }];
      body.querySelector = () => ({});
      ctx.window.ConversationInfo.refreshPresentation();
    });
    const runs = result.html.split('data-run-context-pane="runs">')[1].split('data-run-context-pane="source"')[0];
    const proof = result.html.split('data-run-context-pane="proof"')[1];
    expect(runs).not.toContain('private-context-id');
    expect(runs).not.toContain('conversation-info-carried-run');
    expect(runs).not.toContain('conversation-info-carried-permission');
    expect(proof).toContain('private-context-id');
    expect(proof).toContain('data-receipt-execution-id="' + task.executionId + '"');
    expect(result.html.match(/data-receipt-execution-id=/g)).toHaveLength(1);
  });
});
