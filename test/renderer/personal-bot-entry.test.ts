import { describe, expect, it, beforeEach, vi } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as vm from 'node:vm';

const MODULE_SRC = path.resolve(__dirname, '../../src/renderer/modules/personal-bot.js');

/**
 * The entry point is a shared `uiButton` rendered into the existing detail
 * action row. These tests pin the two things that can silently break: who gets
 * the entry (business rule mirrored from the main process) and what clicking it
 * does (one IPC call, then the conversation the main process resolved).
 */

type FakeNode = {
  html: string;
  removed: boolean;
  disabled: boolean;
};

function makeDom() {
  const sideEffects: Array<{ kind: string; html: string }> = [];
  const host = {
    nodes: [] as FakeNode[],
    insertAdjacentHTML(position: string, html: string) {
      sideEffects.push({ kind: `${position}@host`, html });
      this.nodes.push({ html, removed: false, disabled: false });
    },
    querySelector(selector: string) {
      if (selector !== '[data-personal-bot-enter]') return null;
      const live = this.nodes.find((node) => !node.removed && node.html.includes('data-personal-bot-enter'));
      if (!live) return null;
      return { remove: () => { live.removed = true; } };
    },
  };
  const useBtn = {
    disabled: false,
    parentNode: host,
    insertAdjacentHTML(position: string, html: string) {
      sideEffects.push({ kind: `${position}@use`, html });
      host.nodes.push({ html, removed: false, disabled: false });
    },
  };
  const focusNodes: Record<string, any> = {
    'personal-bot-focus-actions': { hidden: true, innerHTML: '' },
    'personal-bot-welcome': { hidden: true, innerHTML: '' },
    'chat-input': { value: '', focus: vi.fn(), dispatchEvent: vi.fn() },
  };
  const docHandlers: Record<string, Array<(event: any) => void>> = {};
  return {
    host,
    useBtn,
    sideEffects,
    docHandlers,
    focusNodes,
    document: {
      getElementById: (id: string) => (id === 'agents-detail-actions' ? host : id === 'agent-use-btn' ? useBtn : focusNodes[id] || null),
      addEventListener: (type: string, fn: (event: any) => void) => { (docHandlers[type] ||= []).push(fn); },
    },
  };
}

function _pbInterpolate(template: string, vars?: Record<string, string | number>) {
  let out = String(template);
  for (const [k, v] of Object.entries(vars || {})) out = out.split(`{${k}}`).join(String(v));
  return out;
}

function loadModule(overrides: { created?: boolean; conversationId?: string; openError?: string } = {}) {
  const dom = makeDom();
  const open = vi.fn(async (_channel?: string): Promise<any> => (overrides.openError
    ? { ok: false, error: overrides.openError }
    : { ok: true, created: overrides.created === true, conversation_id: overrides.conversationId || 'conv-1' }));
  const setView = vi.fn();
  const toast = vi.fn();
  const loadConversations = vi.fn(async () => undefined);
  const watches: Array<{ callback: (event: any) => void; cancel: ReturnType<typeof vi.fn> }> = [];
  const windowHandlers: Record<string, Array<(event?: any) => void>> = {};
  const stream = vi.fn((_channel: string, _payload: unknown, callback: (event: any) => void) => {
    const watch = { callback, cancel: vi.fn(), promise: new Promise(() => {}) };
    watches.push(watch);
    return watch;
  });
  const sandbox: any = {
    document: dom.document,
    console,
    setTimeout,
    clearTimeout,
    loadConversations,
    uiButton: (opts: any) => {
      const attrs = Object.entries(opts.attrs || {}).map(([k, v]) => `${k}="${v}"`).join(' ');
      return `<button class="${opts.className || ''}" ${attrs}>${opts.label}</button>`;
    },
    uiCard: (opts: any) => `<article class="ui-card">${opts.bodyHtml || ''}</article>`,
    uiStatusPill: (opts: any) => `<span class="ui-status-pill ui-status-pill--${opts.tone}">${opts.label}</span>`,
    uiEmptyState: (opts: any) => `<div class="ui-empty">${opts.title}</div>`,
    uiConfirm: vi.fn(async () => true),
    uiTextarea: (opts: any) => `<textarea id="${opts.id}" data-personal-bot-delegation-message>${opts.value || ''}</textarea>`,
    registerSidePane: vi.fn(() => true),
    setSideTabAvailable: vi.fn(),
    activateSidePane: vi.fn(),
    Event,
    t: (key: string, vars?: Record<string, string | number>) => _pbInterpolate({
      'personal_bot.enter': '进入个人工作台',
      'personal_bot.enter_tooltip': '打开这个 Bot 的最近会话',
      'personal_bot.open_failed': '打开个人工作台失败',
      'personal_bot.workbench_tab': 'Bot 工作台',
      'personal_bot.refresh': '刷新',
      'personal_bot.loading': '正在读取任务…',
      'personal_bot.load_failed': '任务读取失败，可稍后重试。',
      'personal_bot.pane_unbound': '当前会话不属于任何个人 Bot',
      'personal_bot.tasks_empty': '这个 Bot 还没有任务',
      'personal_bot.outputs_empty': '暂无已交付产物',
      'personal_bot.device_this_machine': '本机执行',
      'personal_bot.device_other': '其他设备执行',
      'personal_bot.device_unknown': '执行设备未记录',
      'personal_bot.output_unavailable': '这个产物已不可访问',
      'personal_bot.status.completed': '已完成',
      'personal_bot.status.running': '运行中',
      'personal_bot.status.waiting_user': '待确认',
      'personal_bot.status.failed': '失败',
      'personal_bot.evidence': '执行证据',
      'personal_bot.evidence_loading': '正在读取执行证据…',
      'personal_bot.evidence_failed': '执行证据读取失败',
      'personal_bot.evidence_unavailable': '这个任务的执行记录已不可读',
      'personal_bot.evidence_none': '这个任务没有可展示的执行证据',
      'personal_bot.evidence_pages': '公开页面',
      'personal_bot.evidence_snapshots': '页面快照',
      'personal_bot.evidence_snapshot_text': '页面文本快照',
      'personal_bot.evidence_snapshot_unlabeled': '截图',
      'personal_bot.evidence_file_missing': '文件已不存在',
      'personal_bot.evidence_publishes': '产物发布结果',
      'personal_bot.rules_title': '已确认的规则',
      'personal_bot.rules_empty': '还没有确认过的规则',
      'personal_bot.rules_failed': '规则读取失败',
      'personal_bot.rule_active': '生效中',
      'personal_bot.rule_revoked': '已撤销',
      'personal_bot.rule_version': '版本 {version}',
      'personal_bot.rule_source': '来源 {task}',
      'personal_bot.rule_revoke': '撤销',
      'personal_bot.rule_revoke_confirm': '撤销规则「{purpose}」？之后的新会话不再引用它。',
      'personal_bot.rule_revoke_failed': '撤销规则失败',
      'personal_bot.evidence_assets': '这次带入的规则资产',
      'personal_bot.confirm_for_bot': '用于此 Bot 的同类任务',
      'personal_bot.confirm_for_bot_hint': '按这次实际运行的版本记为本 Bot 的规则',
      'personal_bot.rule_default_purpose': '同类任务',
      'personal_bot.rule_confirm_failed': '确认规则失败',
      'personal_bot.rule_confirmed': '已记为该 Bot 的规则',
      'personal_bot.background.scheduling_enabled': '关窗口后仍会继续调度',
      'personal_bot.background.tray_off': '关窗口会退出，不再调度',
      'personal_bot.background.tray_unavailable': '托盘不可用，关窗口会退出',
      'personal_bot.background.unsupported_platform': '当前平台不支持后台驻留',
      'personal_bot.routines_title': '这个 Bot 的例程',
      'personal_bot.routines_empty': '还没有为这个 Bot 建过例程',
      'personal_bot.routines_failed': '例程读取失败',
      'personal_bot.routine_enabled': '已启用',
      'personal_bot.routine_disabled': '已暂停',
      'personal_bot.routine_never_run': '还没运行过',
      'personal_bot.routine_last_run': '上次 {at}',
      'personal_bot.routine_background_ok': '已确认可后台触发',
      'personal_bot.missed_skip': '漏跑：跳过',
      'personal_bot.missed_run_once': '漏跑：补一次',
      'personal_bot.missed_ask': '漏跑：先问我',
      'personal_bot.delegation_label': 'P3394 委派',
      'personal_bot.delegation.pending': '等待对端回执',
      'personal_bot.delegation.delivered': '对端已交付',
      'personal_bot.delegation.failed': '对端失败',
      'personal_bot.delegation.cancelled': '对端已取消',
      'personal_bot.delegation.awaiting_reconciliation': '结果待核对',
      'personal_bot.action_stop': '停止',
      'personal_bot.action_retry': '重试',
      'personal_bot.action_resume': '恢复',
      'personal_bot.action_stop_confirm': '停止这个任务？正在进行的步骤会以执行端的确认结果为准。',
      'personal_bot.action_failed': '操作失败',
      'personal_bot.action_recover_result': '补投结果',
      'personal_bot.action_reply': '前往确认或回复',
      'personal_bot.action_busy': '正在处理…',
      'personal_bot.binding_ready': '可执行',
      'personal_bot.binding_unavailable': '当前不可执行，请刷新或检查助手与空间设置。',
      'personal_bot.binding_space_unavailable': '原空间已不可用，不能按默认空间继续执行。',
      'personal_bot.default_space': '默认空间',
      'personal_bot.missing_space': '不可用空间（{id}）',
      'personal_bot.publication_partial': '部分交付文件可打开（{delivered}/{requested}）',
      'personal_bot.result_pending': '结果尚未送达会话，可补投；不会重新执行任务。',
      'personal_bot.waiting_reply': '请在会话中检查待确认内容或回复；不会自动批准。',
      'personal_bot.delegation_title': '委派一个子任务',
      'personal_bot.delegation_no_peer': '还没有已接入的对端，暂不能委派',
      'personal_bot.delegation_peers_failed': '对端列表读取失败',
      'personal_bot.delegation_no_task': '这条会话还没有可以委派的任务',
      'personal_bot.delegation_target': '委派任务：{task}',
      'personal_bot.delegation_message_hint': '只写要发给对端的公开输入',
      'personal_bot.delegation_pick_peer': '选择对端',
      'personal_bot.delegation_send_to': '发给 {peer}',
    }[key] || key, vars),
    setView,
    uiToast: toast,
    window: { cogseed: { invoke: open, stream }, addEventListener: (name: string, fn: (event?: any) => void) => { (windowHandlers[name] ||= []).push(fn); } },
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(path.resolve(__dirname, '../../src/renderer/modules/ui-structure.js'), 'utf8'), sandbox);
  sandbox.uiAccordion = sandbox.window.uiAccordion;
  vm.runInContext(fs.readFileSync(MODULE_SRC, 'utf8'), sandbox);
  return { ...dom, api: sandbox, open, setView, toast, loadConversations, stream, watches, windowHandlers };
}

function fireClick(ctx: ReturnType<typeof loadModule>, target: any) {
  for (const fn of ctx.docHandlers.click || []) {
    fn({ target: { closest: () => target }, preventDefault() {} });
  }
}

const baseAgent = {
  agent_id: 'dev-progress',
  name: '研发进度 Bot',
  source: 'custom',
  runtime: { kind: 'in_process' },
  enabled: true,
};

describe('personal bot collaboration workbench', () => {
  const child = { taskId: 'child', rootTaskId: 'root', parentTaskId: 'root', agentId: 'policy', status: 'waiting_user', title: 'Policy check', actions: { abort: true, resume: true } };
  const root = { taskId: 'root', rootTaskId: 'root', status: 'running', title: 'Expense audit', actions: { abort: true }, children: [child], childrenTruncated: false };

  function setup() {
    const ctx = loadModule();
    ctx.open.mockImplementation(async (channel: string, payload: any) => {
      if (channel === 'personal_bot.binding') return { ok: true, binding: { agentId: 'owner', bot: { name: 'Owner' } } };
      if (channel === 'cogseed.task.conversation') return { ok: true, conversationId: payload.conversationId, tasks: [child, root], roots: [root] };
      if (channel === 'cogseed.session.read') return { ok: true, collaboration: { task: root, tasks: [root, child], actors: [{ actorId: 'policy', taskId: 'child', status: 'waiting_user' }], lastProgress: { labelKey: 'run_center.progress_tool_started', toolName: 'read_file' } } };
      if (channel === 'cogseed.task.evidence') return { ok: true, pages: [{ url: 'https://example.com/current' }] };
      return { ok: true };
    });
    return ctx;
  }

  it('selects roots from a compatible flat response and renders compact real child actors', async () => {
    const ctx = setup();
    await ctx.api.syncPersonalBotWorkbench('conv-a');
    expect(ctx.open).toHaveBeenCalledWith('cogseed.session.read', { taskId: 'root' });
    const html = vm.runInContext('personalBotWorkbenchBodyHtml(_personalBotPane)', ctx.api);
    expect(html).toContain('ui-accordion');
    expect(html).toContain('policy');
    expect(html).toContain('Policy check');
    expect(html).toContain('read_file');
    expect(html).toContain('data-personal-bot-reply="child"');
    expect(html).not.toContain('data-personal-bot-task-action="abort" data-personal-bot-task="child"');
    expect(html).not.toContain('data-personal-bot-task-action="resume" data-personal-bot-task="child"');
    const delegation = vm.runInContext('personalBotDelegationHtml({ ..._personalBotPane, peers: [{ agentId: "peer" }] })', ctx.api);
    expect(delegation).toContain('data-personal-bot-delegate="root"');
    await ctx.api.runPersonalBotTaskAction('child', 'abort');
    expect(ctx.open).toHaveBeenCalledWith('cogseed.task.action', { taskId: 'root', action: 'abort' });
    const count = ctx.open.mock.calls.filter(call => call[0] === 'cogseed.task.action').length;
    await expect(ctx.api.runPersonalBotTaskAction('child', 'resume')).resolves.toBe(false);
    expect(ctx.open.mock.calls.filter(call => call[0] === 'cogseed.task.action')).toHaveLength(count);
  });

  it.each([
    ['roots', 'completed', false],
    ['roots', 'completed', true],
    ['flat', 'completed', false],
    ['flat', 'completed', true],
    ['roots', 'waiting_user', false],
    ['roots', 'running', false],
    ['roots', 'failed', false],
    ['roots', 'cancelled', false],
  ] as const)('focuses the latest root in the %s page when it is %s (reverse order: %s)', async (projection, status, reverse) => {
    const ctx = loadModule();
    ctx.focusNodes['chat-side-workbench-body'] = { innerHTML: '' };
    const cid = 'header-focus-conversation';
    // An old preparation can receive later updates without becoming the new request.
    const preparation = { taskId: 'preparation', rootTaskId: 'preparation', conversationId: cid,
      title: 'Old preparation', status: 'waiting_user', actions: { abort: true },
      createdAt: '2026-12-02T09:50:00Z', updatedAt: '2026-12-02T10:30:00Z' };
    const reimbursement = { taskId: 'reimbursement', rootTaskId: 'reimbursement', conversationId: cid,
      title: 'New reimbursement', status, actions: {},
      createdAt: '2026-12-02T09:51:00Z', updatedAt: '2026-12-02T09:52:00Z' };
    const descendant = { ...child, conversationId: cid, parentTaskId: reimbursement.taskId,
      rootTaskId: reimbursement.taskId, createdAt: '2026-12-02T11:00:00Z', updatedAt: '2026-12-02T11:00:00Z' };
    const roots = reverse ? [reimbursement, preparation] : [preparation, reimbursement];
    const originalRoots = JSON.stringify(roots);
    ctx.open.mockImplementation(async (channel: string, payload: any) => {
      if (channel === 'personal_bot.binding') return { ok: true, binding: { agentId: 'owner', bot: { name: 'Owner' } } };
      if (channel === 'cogseed.task.conversation') return { ok: true, conversationId: cid,
        tasks: [descendant, ...roots], ...(projection === 'roots' ? { roots } : {}) };
      if (channel === 'cogseed.session.read') return { ok: true,
        collaboration: { task: reimbursement, tasks: [reimbursement, descendant] } };
      return { ok: true };
    });

    await ctx.api.syncPersonalBotWorkbench(cid);

    const header = ctx.focusNodes['personal-bot-focus-actions'].innerHTML;
    const labels: Record<string, string> = { waiting_user: '待确认', running: '运行中', failed: '失败' };
    const label = labels[status];
    if (label) {
      expect(header).toContain('personal-bot-focus-status');
      expect(header).toContain(label);
    } else {
      expect(header).not.toContain('personal-bot-focus-status');
    }
    if (status !== 'waiting_user') expect(header).not.toContain('待确认');
    const details = ctx.focusNodes['chat-side-workbench-body'].innerHTML;
    expect(details).toContain('Old preparation');
    expect(details).toContain('待确认');
    expect(details).toContain('data-personal-bot-reply="preparation"');
    expect(details).toContain('New reimbursement');
    expect(ctx.open).toHaveBeenCalledWith('cogseed.session.read', { taskId: reimbursement.taskId });
    expect(ctx.open).not.toHaveBeenCalledWith('cogseed.session.read', { taskId: preparation.taskId });
    expect(ctx.open.mock.calls.every(([channel]) => ['personal_bot.binding', 'cogseed.task.conversation',
      'cogseed.session.read', 'personal_bot.list_rules', 'personal_bot.routines',
      'personal_bot.background', 'personal_bot.delegation_peers'].includes(channel))).toBe(true);
    expect(preparation.status).toBe('waiting_user');
    expect(JSON.stringify(roots)).toBe(originalRoots);
  });

  it('translates the host owner-delivery missing reason through the real run-summary dictionary', () => {
    const source = fs.readFileSync(path.resolve(__dirname, '../../src/renderer/modules/conversation.js'), 'utf8');
    const fn = source.slice(source.indexOf('function _runSummaryReasonLabel('), source.indexOf('function _renderRunSummaryHtml('));
    for (const lang of ['en', 'zh', 'ja', 'pt']) {
      const dictionary = JSON.parse(fs.readFileSync(path.resolve(__dirname, `../../src/renderer/locales/${lang}.json`), 'utf8'));
      const sandbox = vm.createContext({ t: (key: string) => dictionary[key] || key });
      vm.runInContext(fn, sandbox);
      const reason = vm.runInContext("_runSummaryReasonLabel('owner_final_delivery_missing')", sandbox);
      expect(reason).toBe(dictionary['chat.run_summary.reason.owner_final_delivery_missing']);
      expect(reason).not.toBe(dictionary['chat.run_summary.reason.unknown']);
    }
  });

  it('debounces real task events, reloads open evidence, and disposes stale conversation watches', async () => {
    vi.useFakeTimers();
    try {
      const ctx = setup();
      await ctx.api.syncPersonalBotWorkbench('conv-a');
      expect(ctx.stream).toHaveBeenCalledWith('cogseed.dashboard.watch', {}, expect.any(Function));
      await ctx.api.loadPersonalBotEvidence('child');
      const first = ctx.watches[0];
      const before = ctx.open.mock.calls.filter(call => call[0] === 'cogseed.task.conversation').length;
      first.callback({ type: 'change', change: { taskId: 'child' } });
      first.callback({ type: 'change', change: { taskId: 'child' } });
      expect(vm.runInContext('_personalBotPane.evidence.child.data', ctx.api)).toBeUndefined();
      await vi.advanceTimersByTimeAsync(400);
      expect(ctx.open.mock.calls.filter(call => call[0] === 'cogseed.task.conversation')).toHaveLength(before + 1);
      expect(ctx.open.mock.calls.filter(call => call[0] === 'cogseed.task.evidence')).toHaveLength(2);
      expect(vm.runInContext('_personalBotPane.evidence.child.data.pages[0].url', ctx.api)).toBe('https://example.com/current');
      first.callback({ type: 'change', change: { taskId: 'child' } });
      await ctx.api.syncPersonalBotWorkbench('conv-b');
      expect(first.cancel).toHaveBeenCalledOnce();
      const afterSwitch = ctx.open.mock.calls.length;
      first.callback({ type: 'change', change: { taskId: 'child' } });
      await vi.advanceTimersByTimeAsync(400);
      expect(ctx.open.mock.calls).toHaveLength(afterSwitch);
      for (const fn of ctx.windowHandlers.beforeunload || []) fn();
      expect(ctx.watches.at(-1)?.cancel).toHaveBeenCalledOnce();
    } finally { vi.useRealTimers(); }
  });

  it('rejects late process/evidence results after an invalidation or conversation switch', async () => {
    const ctx = setup();
    await ctx.api.syncPersonalBotWorkbench('conv-a');
    let finish: (value: any) => void = () => {};
    const normal = ctx.open.getMockImplementation()!;
    ctx.open.mockImplementation((channel: string, payload: any) => channel === 'cogseed.task.evidence'
      ? new Promise(resolve => { finish = resolve; }) : normal(channel, payload));
    const pending = ctx.api.loadPersonalBotEvidence('child');
    ctx.watches[0].callback({ type: 'change', change: { taskId: 'child' } });
    await ctx.api.syncPersonalBotWorkbench('conv-b');
    finish({ ok: true, pages: [{ url: 'https://example.com/stale' }] });
    await pending;
    expect(vm.runInContext('Object.keys(_personalBotPane.evidence)', ctx.api)).toEqual([]);
  });

  it.each(['cogseed.task.conversation', 'cogseed.session.read'])('coalesces dense events while %s is in flight and replays fresh evidence', async slowChannel => {
    vi.useFakeTimers();
    let ctx: ReturnType<typeof setup> | undefined;
    try {
      ctx = setup();
      await ctx.api.syncPersonalBotWorkbench('conv-a');
      await ctx.api.loadPersonalBotEvidence('child');
      const normal = ctx.open.getMockImplementation()!;
      let revision = 1;
      let finishRead: (value: any) => void = () => {};
      let finishEvidence: (value: any) => void = () => {};
      let slowResponse: any;
      let readBlocked = false;
      let evidenceBlocked = false;
      ctx.open.mockImplementation(async (channel: string, payload: any) => {
        const value = await normal(channel, payload);
        if (channel === 'cogseed.session.read') value.collaboration.lastProgress.toolName = `progress-${revision}`;
        if (channel === slowChannel && !readBlocked) {
          readBlocked = true;
          slowResponse = value;
          return new Promise(resolve => { finishRead = resolve; });
        }
        if (channel === 'cogseed.task.evidence') {
          if (!evidenceBlocked) {
            evidenceBlocked = true;
            return new Promise(resolve => { finishEvidence = resolve; });
          }
          return { ok: true, pages: [{ url: `https://example.com/revision-${revision}` }] };
        }
        return value;
      });
      const before = ctx.open.mock.calls.filter(call => call[0] === 'cogseed.task.conversation').length;
      const pending = ctx.api.refreshPersonalBotWorkbench();
      await vi.advanceTimersByTimeAsync(0);
      expect(readBlocked).toBe(true);
      const watch = ctx.watches[0];
      // 100ms events outlast both the 400ms debounce and the slow read.
      for (let i = 0; i < 12; i++) {
        watch.callback({ type: 'change', change: { taskId: 'child' } });
        await vi.advanceTimersByTimeAsync(100);
      }
      expect(ctx.open.mock.calls.filter(call => call[0] === 'cogseed.task.conversation')).toHaveLength(before + 1);
      finishRead(slowResponse);
      await vi.advanceTimersByTimeAsync(0);
      expect(vm.runInContext('_personalBotPane.process.lastProgress.toolName', ctx.api)).toBe('progress-1');
      expect(evidenceBlocked).toBe(true);
      // Another event invalidates the evidence read itself, but must not
      // discard this pass's progress or start a concurrent refresh.
      revision = 2;
      watch.callback({ type: 'change', change: { taskId: 'child' } });
      finishEvidence({ ok: true, pages: [{ url: 'https://example.com/stale-revision-1' }] });
      await pending;
      expect(vm.runInContext('_personalBotPane.process.lastProgress.toolName', ctx.api)).toBe('progress-1');
      expect(vm.runInContext('_personalBotPane.evidence.child.data', ctx.api)).toBeUndefined();
      await vi.advanceTimersByTimeAsync(400);
      expect(ctx.open.mock.calls.filter(call => call[0] === 'cogseed.task.conversation')).toHaveLength(before + 2);
      expect(vm.runInContext('_personalBotPane.process.lastProgress.toolName', ctx.api)).toBe('progress-2');
      expect(vm.runInContext('_personalBotPane.evidence.child.data.pages[0].url', ctx.api)).toBe('https://example.com/revision-2');
      await vi.advanceTimersByTimeAsync(800);
      expect(ctx.open.mock.calls.filter(call => call[0] === 'cogseed.task.conversation')).toHaveLength(before + 2);
    } finally {
      for (const fn of ctx?.windowHandlers.beforeunload || []) fn();
      vi.useRealTimers();
    }
  });

  it.each(['agents', 'personal-bots'])('disposes on navigation to %s and re-subscribes only for the visible conversation', async view => {
    vi.useFakeTimers();
    let ctx: ReturnType<typeof setup> | undefined;
    try {
      ctx = setup();
      ctx.api.currentView = 'conversation';
      ctx.api.currentCid = 'conv-a';
      await ctx.api.syncPersonalBotWorkbench('conv-a');
      const first = ctx.watches[0];
      const normal = ctx.open.getMockImplementation()!;
      let finish: (value: any) => void = () => {};
      ctx.open.mockImplementation((channel: string, payload: any) => channel === 'cogseed.session.read'
        ? new Promise(resolve => { finish = resolve; }) : normal(channel, payload));
      const pending = ctx.api.refreshPersonalBotWorkbench();
      await vi.advanceTimersByTimeAsync(0);
      first.callback({ type: 'change', change: { taskId: 'child' } });
      ctx.api.currentView = view;
      for (const fn of ctx.windowHandlers['cogseed:view-changed'] || []) fn({ detail: { view } });
      expect(first.cancel).toHaveBeenCalledOnce();
      const callsAtLeave = ctx.open.mock.calls.length;
      first.callback({ type: 'change', change: { taskId: 'child' } });
      await ctx.api.refreshPersonalBotWorkbench();
      await vi.advanceTimersByTimeAsync(800);
      expect(ctx.open.mock.calls).toHaveLength(callsAtLeave);
      finish({ ok: true, collaboration: { task: root, lastProgress: { toolName: 'late-offscreen' } } });
      await pending;
      expect(vm.runInContext('_personalBotPane.process?.lastProgress.toolName', ctx.api)).not.toBe('late-offscreen');
      ctx.open.mockImplementation(normal);
      ctx.api.currentView = 'conversation';
      for (const fn of ctx.windowHandlers['cogseed:view-changed'] || []) fn({ detail: { view: 'conversation', cid: 'conv-a' } });
      // setView's existing on-enter path invokes sync after broadcasting.
      await ctx.api.syncPersonalBotWorkbench('conv-a');
      expect(ctx.watches).toHaveLength(2);
      expect(vm.runInContext('_personalBotPane.process.lastProgress.toolName', ctx.api)).toBe('read_file');
      const callsAfterReturn = ctx.open.mock.calls.length;
      first.callback({ type: 'change', change: { taskId: 'child' } });
      ctx.api.currentCid = 'conv-b';
      ctx.watches[1].callback({ type: 'change', change: { taskId: 'child' } });
      await vi.advanceTimersByTimeAsync(800);
      expect(ctx.open.mock.calls).toHaveLength(callsAfterReturn);
    } finally {
      for (const fn of ctx?.windowHandlers.beforeunload || []) fn();
      vi.useRealTimers();
    }
  });

  it('preserves a child disclosure while loading its task evidence', async () => {
    const ctx = setup();
    await ctx.api.syncPersonalBotWorkbench('conv-a');
    const body = { innerHTML: '', querySelectorAll: () => [{ getAttribute: () => 'child', querySelector: () => ({ open: true }) }] };
    ctx.focusNodes['chat-side-workbench-body'] = body;
    await ctx.api.loadPersonalBotEvidence('child');
    expect(body.innerHTML).toMatch(/data-personal-bot-child="child"[^]*?<details[^>]* open/);
  });

  it('does not let a late session.read overwrite a newly selected conversation', async () => {
    const ctx = setup();
    const normal = ctx.open.getMockImplementation()!;
    let finish: (value: any) => void = () => {};
    ctx.open.mockImplementation((channel: string, payload: any) => channel === 'cogseed.session.read'
      ? new Promise(resolve => { finish = resolve; }) : normal(channel, payload));
    const pending = ctx.api.syncPersonalBotWorkbench('conv-a');
    await vi.waitFor(() => expect(ctx.open).toHaveBeenCalledWith('cogseed.session.read', { taskId: 'root' }));
    ctx.open.mockImplementation(normal);
    await ctx.api.syncPersonalBotWorkbench('conv-b');
    finish({ ok: true, collaboration: { task: { taskId: 'root', conversationId: 'conv-a' }, lastProgress: { toolName: 'stale_tool' } } });
    await pending;
    expect(vm.runInContext('_personalBotPane.process.lastProgress.toolName', ctx.api)).toBe('read_file');
  });
});

describe('personal bot entry — eligibility', () => {
  it('accepts existing native Agents from custom and installed sources without cloning', () => {
    const ctx = loadModule();
    expect(ctx.api.personalBotEligible(baseAgent)).toBe(true);
    expect(ctx.api.personalBotEligible({ ...baseAgent, runtime: undefined })).toBe(true);
    expect(ctx.api.personalBotEligible({ ...baseAgent, source: 'marketplace' })).toBe(true);
    expect(ctx.api.personalBotEligible({ ...baseAgent, agent_id: 'commander' })).toBe(false);
    expect(ctx.api.personalBotEligible({ ...baseAgent, runtime: { kind: 'p3394-gateway' } })).toBe(false);
    expect(ctx.api.personalBotEligible({ ...baseAgent, runtime: { kind: 'cli' } })).toBe(false);
    // Management-only agents own a separate management surface, not a chat Bot.
    expect(ctx.api.personalBotEligible({ ...baseAgent, interaction_mode: 'management_only' })).toBe(false);
    expect(ctx.api.personalBotEligible(null)).toBe(false);
    expect(ctx.api.personalBotEligible({ name: 'no id', source: 'custom' })).toBe(false);
  });

  it('renders a shared uiButton before the existing use action, without duplicates', () => {
    const ctx = loadModule();
    expect(ctx.api.renderPersonalBotEntry(baseAgent)).toBe(true);
    expect(ctx.sideEffects).toHaveLength(1);
    expect(ctx.sideEffects[0].kind).toBe('beforebegin@use');
    expect(ctx.sideEffects[0].html).toContain('data-personal-bot-enter');
    expect(ctx.sideEffects[0].html).toContain('进入个人工作台');

    // i18n-change re-renders: one live entry, never two.
    expect(ctx.api.renderPersonalBotEntry(baseAgent)).toBe(true);
    expect(ctx.host.nodes.filter((node) => !node.removed)).toHaveLength(1);
  });

  it('removes the entry when the Agent is not eligible', () => {
    const ctx = loadModule();
    ctx.api.renderPersonalBotEntry(baseAgent);
    expect(ctx.api.renderPersonalBotEntry({ ...baseAgent, runtime: { kind: 'cli' } })).toBe(false);
    expect(ctx.host.nodes.every((node) => node.removed)).toBe(true);
  });
});

describe('personal bot entry — click', () => {
  beforeEach(() => { vi.clearAllMocks(); });

  it('opens an identified Bot without expanding details and makes draft suggestions safe', async () => {
    const ctx = loadModule();
    ctx.open.mockImplementation(async (channel?: string) => {
      if (channel === 'personal_bot.open') return { ok: true, conversation_id: 'conv-1' };
      if (channel === 'personal_bot.binding') return { ok: true, binding: { agentId: 'dev-progress', bot: { name: 'Progress Bot', enabled: true } } };
      return { ok: true };
    });

    await ctx.api.openPersonalBotWorkbench('dev-progress');

    expect(ctx.api.activateSidePane).not.toHaveBeenCalled();
    expect(ctx.focusNodes['personal-bot-welcome'].innerHTML).toContain('Progress Bot');
    expect(ctx.focusNodes['personal-bot-focus-actions'].innerHTML).toContain('data-personal-bot-show-details');
    expect(ctx.focusNodes['personal-bot-focus-actions'].innerHTML).not.toContain('data-personal-bot-new-session');
    expect(ctx.api.fillPersonalBotDraft('materials')).toBe(true);
    const input = ctx.focusNodes['chat-input'];
    expect(input.value).toBeTruthy();
    input.value = 'existing draft';
    expect(ctx.api.fillPersonalBotDraft('browser')).toBe(false);
    expect(input.value).toBe('existing draft');
    expect(ctx.open.mock.calls.some(([name]) => /send/i.test(name))).toBe(false);
  });

  it('opens the latest conversation and switches to it', async () => {
    const ctx = loadModule();
    ctx.api.renderPersonalBotEntry(baseAgent);
    fireClick(ctx, { disabled: false });
    expect(ctx.open).toHaveBeenCalledWith('personal_bot.open', { agentId: 'dev-progress', mode: 'latest', spaceId: null });
    await vi.waitFor(() => expect(ctx.setView).toHaveBeenCalledWith('conversation', 'conv-1'));
  });

  it('refreshes the sidebar only when the open created a conversation', async () => {
    const created = loadModule({ created: true, conversationId: 'conv-new' });
    created.api.renderPersonalBotEntry(baseAgent);
    fireClick(created, { disabled: false });
    await vi.waitFor(() => expect(created.setView).toHaveBeenCalledWith('conversation', 'conv-new'));
    expect(created.loadConversations).toHaveBeenCalledTimes(1);

    const existing = loadModule({ created: false });
    existing.api.renderPersonalBotEntry(baseAgent);
    fireClick(existing, { disabled: false });
    await vi.waitFor(() => expect(existing.setView).toHaveBeenCalled());
    expect(existing.loadConversations).not.toHaveBeenCalled();
  });

  it('reports a failed open without switching views', async () => {
    const ctx = loadModule({ openError: 'agent_disabled' });
    ctx.api.renderPersonalBotEntry(baseAgent);
    fireClick(ctx, { disabled: false });
    await vi.waitFor(() => expect(ctx.toast).toHaveBeenCalled());
    expect(ctx.setView).not.toHaveBeenCalled();
  });
});

describe('personal bot workbench pane — pure rendering', () => {
  const ctx = loadModule();

  it.each(['failed', 'timeout', 'not_indexable', 'skipped'])('shows readable snapshots and the actual %s collection result together', async kind => {
    const ctx = loadModule();
    const dictionary = JSON.parse(fs.readFileSync(path.resolve(__dirname, '../../src/renderer/locales/zh.json'), 'utf8'));
    ctx.api.t = (key: string, vars: any) => _pbInterpolate(dictionary[key] || key, vars);
    const output = { name: 'snapshot.md', snapshotPath: '/snap/version/snapshot.md', receiptRef: 'pub-file',
      collection: { status: kind === 'not_indexable' ? 'skipped' : kind, ...(kind === 'not_indexable' ? { reason: kind } : {}) } };
    const task = { taskId: 'task-snapshot', status: 'completed', outputs: [output],
      publication: { status: 'published', delivered: 1, requested: 1 } };
    const html = ctx.api.personalBotTaskHtml(task);
    const label = { failed: '归集失败', timeout: '归集超时', not_indexable: '此格式不入库', skipped: '已跳过归集' }[kind];
    expect(html).toContain(label);
    expect(html).toContain('data-personal-bot-output="pub-file"');
    expect(html).not.toMatch(/发布成功|已入库|文件已不存在/);
    ctx.api.projectedTask = task;
    vm.runInContext("_personalBotPane.cid = 'conv-1'; _personalBotPane.tasks = [projectedTask]", ctx.api);
    const preview = vi.fn(); ctx.api.window.openChatFileViewer = preview;
    ctx.open.mockResolvedValueOnce({ exists: true, isFile: true, path: output.snapshotPath });
    await ctx.docHandlers.click[0]({ target: { closest: (selector: string) => selector === '[data-personal-bot-output]'
      ? { getAttribute: (name: string) => name === 'data-personal-bot-task' ? task.taskId : output.receiptRef } : null }, preventDefault() {} });
    expect(preview).toHaveBeenCalledWith(output.snapshotPath, output.name, { cid: 'conv-1', readOnly: true });
  });

  it('resolves non-focus roots and repeated child actors through the current directory and conversation members', () => {
    const ctx = loadModule();
    const source = fs.readFileSync(path.resolve(__dirname, '../../src/renderer/modules/conversation.js'), 'utf8');
    const begin = source.indexOf('function _knownGroupActorLabel(');
    vm.runInContext(source.slice(begin, source.indexOf('\nfunction _setPlaceholderActor(', begin)), ctx.api);
    ctx.api._agentsCache = [{ agent_id: 'agent-directory', name: 'Directory specialist' }];
    ctx.api._groupMembersCache = new Map([['conv-snapshot', [{ id: 'member-only', name: 'Member specialist' }]],
      ['conv-other', [{ id: 'member-only', name: 'Wrong conversation' }]]]);
    const children = ['one', 'two'].map(taskId => ({ taskId, agentId: 'agent-directory', status: 'completed' }));
    children.push({ taskId: 'three', agentId: 'member-only', status: 'completed' });
    const root = { taskId: 'non-focus', children };
    const html = ctx.api._pbChildrenHtml(root, { cid: 'conv-snapshot', process: { task: { taskId: 'focus' }, actors: [] } });
    expect(html.match(/Directory specialist/g)).toHaveLength(2);
    expect(html).toContain('Member specialist');
    expect(html).not.toContain('Wrong conversation');
    const focus = ctx.api._pbChildrenHtml(root, { cid: 'conv-snapshot', process: { task: root,
      actors: [{ taskId: 'one', actorId: 'agent-directory', displayName: 'Stale process name' }] } });
    expect(focus.match(/Directory specialist/g)).toHaveLength(2);
    // Account cache replacement must not retain a label from the previous account.
    ctx.api._agentsCache = []; ctx.api._groupMembersCache = new Map();
    expect(ctx.api._pbChildrenHtml(root, { cid: 'conv-snapshot' })).not.toContain('Directory specialist');
    expect(children[0].agentId).toBe('agent-directory');
  });

  it('shows the bound space and does not relabel an unavailable space as default', () => {
    const html = ctx.api.personalBotWorkbenchBodyHtml({
      binding: { agentId: 'dev-progress', bot: baseAgent, spaceId: 'sp_deleted', spaceName: null,
        availability: { canSend: false, reason: 'space_unavailable' } }, tasks: [],
    });
    expect(html).toContain('不可用空间（sp_deleted）');
    expect(html).toContain('不能按默认空间继续执行');
    expect(html).not.toContain('>默认空间<');
  });

  it('separates task status, partial publication and pending result delivery', () => {
    const html = ctx.api.personalBotTaskHtml({
      taskId: 'task-partial', status: 'failed', outputs: [], resultDeliveryState: 'pending-recovery',
      publication: { status: 'partial', requested: 2, delivered: 1 }, actions: { recoverResult: true },
    });
    expect(html).toContain('部分交付文件可打开（1/2）');
    expect(html).toContain('结果尚未送达会话');
    expect(html).toContain('data-personal-bot-task-action="recover-result"');
    expect(ctx.api.personalBotTaskHtml({ taskId: 'running-task', status: 'running', resultDeliveryState: 'pending' }))
      .not.toContain('结果尚未送达会话');
  });

  it('directs waiting-user tasks to the existing conversation without offering automatic approval', () => {
    const html = ctx.api.personalBotTaskHtml({ taskId: 'task-wait', status: 'waiting_user', actions: { abort: true } });
    expect(html).toContain('data-personal-bot-reply="task-wait"');
    expect(html).toContain('不会自动批准');
    expect(html).not.toContain('data-personal-bot-task-action="approve"');
  });

  it('labels the executing device only when the record names one', () => {
    expect(ctx.api.personalBotDeviceLabel({ deviceId: 'dev-1', deviceIsCurrent: true })).toBe('本机执行');
    expect(ctx.api.personalBotDeviceLabel({ deviceId: 'dev-2', deviceIsCurrent: false })).toBe('其他设备执行');
    expect(ctx.api.personalBotDeviceLabel({})).toBe('执行设备未记录');
  });

  it('maps task status onto the shared pill tones', () => {
    expect(ctx.api.personalBotStatusTone('completed')).toBe('success');
    expect(ctx.api.personalBotStatusTone('waiting_user')).toBe('attention');
    expect(ctx.api.personalBotStatusTone('failed')).toBe('critical');
    expect(ctx.api.personalBotStatusTone('running')).toBe('neutral');
  });

  it('renders a task with status, device and only its delivered outputs', () => {
    const html = ctx.api.personalBotTaskHtml({
      taskId: 'cogseed-task-1',
      title: '发版审计',
      status: 'completed',
      deviceId: 'dev-1',
      deviceIsCurrent: true,
      updatedAt: '2026-11-23T10:00:00.000Z',
      outputs: [{ name: 'release-audit.md', version: 'v2', receiptRef: 'ev-md', realPath: '/work/release-audit.md' }],
    });
    expect(html).toContain('发版审计');
    expect(html).toContain('已完成');
    expect(html).toContain('本机执行');
    expect(html).toContain('data-personal-bot-output="ev-md"');
    expect(html).toContain('release-audit.md');
    expect(html).not.toContain('暂无已交付产物');
  });

  it('checks access before opening a delivered Markdown file in the conversation-scoped viewer', async () => {
    const ctx = loadModule();
    const preview = vi.fn();
    ctx.api.window.openSideBrowser = vi.fn(() => false);
    ctx.api.window.openChatFileViewer = preview;
    vm.runInContext(`
      _personalBotPane.cid = 'conv-1';
      _personalBotPane.tasks = [{
        taskId: 'task-1',
        outputs: [{ name: 'todo.md', realPath: '/work/todo.md', receiptRef: 'publish-1' }]
      }];
    `, ctx.api);
    const attributes: Record<string, string> = {
      'data-personal-bot-task': 'task-1',
      'data-personal-bot-output': 'publish-1',
    };
    const click = () => ctx.docHandlers.click[0]({
      target: { closest: (selector: string) => selector === '[data-personal-bot-output]'
        ? { getAttribute: (name: string) => attributes[name] } : null },
      preventDefault() {},
    });
    ctx.open.mockResolvedValueOnce({ exists: true, isFile: true, path: '/work/todo.md' });
    await click();
    expect(ctx.open).toHaveBeenCalledWith('workspace.statPath', { cid: 'conv-1', path: '/work/todo.md' });
    expect(preview).toHaveBeenCalledWith('/work/todo.md', 'todo.md', { cid: 'conv-1' });
    ctx.open.mockRejectedValueOnce(new Error('path is outside the user workspace'));
    await click();
    expect(preview).toHaveBeenCalledTimes(1);
    expect(ctx.toast).toHaveBeenCalledWith('这个产物已不可访问', { variant: 'warning' });
  });

  it('shows the empty state for a task without deliverables', () => {
    const html = ctx.api.personalBotTaskHtml({
      taskId: 'cogseed-task-2', title: '还没产物', status: 'running', outputs: [],
    });
    expect(html).toContain('暂无已交付产物');
  });

  it('picks the body state: unbound, empty, loading, and error', () => {
    expect(ctx.api.personalBotWorkbenchBodyHtml({ binding: null })).toContain('不属于任何个人 Bot');
    expect(ctx.api.personalBotWorkbenchBodyHtml({ binding: { agentId: 'a' }, tasks: [] })).toContain('还没有任务');
    expect(ctx.api.personalBotWorkbenchBodyHtml({ binding: { agentId: 'a' }, tasks: [], loading: true })).toContain('正在读取任务');
    expect(ctx.api.personalBotWorkbenchBodyHtml({ binding: { agentId: 'a' }, tasks: [{ taskId: 't', title: 'x' }], error: 'boom' })).toContain('任务读取失败');
  });
});

describe('personal bot workbench pane — evidence', () => {
  const ctx = loadModule();

  it('shows the pages the task actually opened and flags a missing screenshot', () => {
    const html = ctx.api.personalBotEvidenceHtml({
      data: {
        taskId: 't1',
        pages: [{ url: 'https://example.com/releases', at: '2026-11-23T00:00:00.000Z' }],
        snapshots: [
          { kind: 'snapshot', at: '2026-11-23T00:00:01.000Z' },
          { kind: 'screenshot', at: '2026-11-23T00:00:02.000Z', path: '/tmp/gone.png', exists: false },
        ],
        publishes: [{ path: '/work/out/release-audit.json', status: 'failed', reason: 'outside_roots' }],
      },
    });
    expect(html).toContain('公开页面');
    expect(html).toContain('https://example.com/releases');
    expect(html).toContain('页面文本快照');
    expect(html).toContain('gone.png');
    expect(html).toContain('文件已不存在');
    expect(html).toContain('产物发布结果');
    // A failed publish must not look like a delivered file.
    expect(html).toContain('ui-status-pill--critical');
  });

  it('distinguishes loading, failure, unreadable and genuinely empty', () => {
    expect(ctx.api.personalBotEvidenceHtml({ loading: true })).toContain('正在读取执行证据');
    expect(ctx.api.personalBotEvidenceHtml({ error: 'boom' })).toContain('执行证据读取失败');
    expect(ctx.api.personalBotEvidenceHtml({ data: { unavailable: 'ENOENT' } })).toContain('执行记录已不可读');
    expect(ctx.api.personalBotEvidenceHtml({ data: { pages: [], snapshots: [], publishes: [] } })).toContain('没有可展示的执行证据');
    expect(ctx.api.personalBotEvidenceHtml(undefined)).toBe('');
  });

  it('offers an evidence toggle on every task card', () => {
    const html = ctx.api.personalBotTaskHtml({ taskId: 'cogseed-task-9', title: 'x', status: 'running', outputs: [] });
    expect(html).toContain('data-personal-bot-evidence="cogseed-task-9"');
    expect(html).toContain('data-personal-bot-evidence-body="cogseed-task-9"');
  });
});

describe('personal bot workbench pane — rules', () => {
  const ctx = loadModule();

  it('lists an active rule with its scope, version, source and a revoke action', () => {
    const html = ctx.api.personalBotRulesHtml([{
      ruleId: 'pbrule_task-1_aa-release-rule',
      assetId: 'aa-release-rule',
      assetVersion: 'v3',
      purpose: '发版审计口径',
      sourceTaskId: 'cogseed-task-1',
      confirmedAt: '2026-11-23T00:00:00.000Z',
    }]);
    expect(html).toContain('发版审计口径');
    expect(html).toContain('生效中');
    expect(html).toContain('版本 v3');
    expect(html).toContain('来源 cogseed-task-1');
    expect(html).toContain('data-personal-bot-revoke-rule="pbrule_task-1_aa-release-rule"');
  });

  it('keeps a revoked rule visible without offering revoke again', () => {
    const html = ctx.api.personalBotRulesHtml([{
      ruleId: 'r1', assetId: 'a1', assetVersion: 'v1', purpose: '旧规则',
      confirmedAt: '2026-11-23T00:00:00.000Z', revokedAt: '2026-11-23T01:00:00.000Z',
    }]);
    expect(html).toContain('已撤销');
    expect(html).not.toContain('data-personal-bot-revoke-rule');
  });

  it('distinguishes an empty list from a read failure', () => {
    expect(ctx.api.personalBotRulesHtml([], {})).toContain('还没有确认过的规则');
    expect(ctx.api.personalBotRulesHtml([], { rulesError: 'boom' })).toContain('规则读取失败');
  });

  it('includes the rules section in the pane body after the tasks', () => {
    const html = ctx.api.personalBotWorkbenchBodyHtml({
      binding: { agentId: 'dev-progress', bot: { name: 'Bot' } },
      tasks: [{ taskId: 't1', title: '任务', status: 'completed', outputs: [] }],
      rules: [],
    });
    expect(html).toContain('已确认的规则');
    expect(html.indexOf('任务')).toBeLessThan(html.indexOf('已确认的规则'));
  });
});

describe('personal bot workbench pane — confirming a rule from evidence', () => {
  const ctx = loadModule();

  it('offers the confirm action only for an asset version that is not yet a rule', () => {
    const evidence = {
      data: {
        pages: [], snapshots: [], publishes: [],
        assets: [
          { assetId: 'aa-release-rule', assetVersion: 'v3' },
          { assetId: 'aa-other-rule', assetVersion: 'v7' },
        ],
      },
    };
    const html = ctx.api.personalBotEvidenceHtml(evidence, {
      confirmed: new Set(['aa-release-rule@v3']),
      taskId: 'cogseed-task-1',
    });
    expect(html).toContain('这次带入的规则资产');
    expect(html).toContain('aa-other-rule · v7');
    expect(html).toContain('data-personal-bot-confirm-rule="aa-other-rule@v7"');
    expect(html).toContain('data-personal-bot-rule-task="cogseed-task-1"');
    // The already-confirmed version shows a state, not another button.
    expect(html).not.toContain('data-personal-bot-confirm-rule="aa-release-rule@v3"');
    expect(html).toContain('生效中');
  });

  it('does not offer confirmation when no asset was actually loaded', () => {
    const html = ctx.api.personalBotEvidenceHtml({ data: { pages: [], snapshots: [], publishes: [], assets: [] } });
    expect(html).toContain('没有可展示的执行证据');
  });
});

describe('personal bot workbench pane — background capability', () => {
  const ctx = loadModule();

  it('states exactly what closing the window does', () => {
    expect(ctx.api.personalBotBackgroundHtml({ scheduling: true, code: 'scheduling_enabled' }))
      .toContain('关窗口后仍会继续调度');
    expect(ctx.api.personalBotBackgroundHtml({ scheduling: false, code: 'tray_off' }))
      .toContain('关窗口会退出');
    expect(ctx.api.personalBotBackgroundHtml({ scheduling: false, code: 'tray_unavailable' }))
      .toContain('托盘不可用');
    expect(ctx.api.personalBotBackgroundHtml({ scheduling: false, code: 'unsupported_platform' }))
      .toContain('当前平台不支持');
    expect(ctx.api.personalBotBackgroundHtml(null)).toBe('');
  });

  it('marks a scheduling-capable machine differently from a non-one', () => {
    const capable = ctx.api.personalBotBackgroundHtml({ scheduling: true, code: 'scheduling_enabled' });
    const blocked = ctx.api.personalBotBackgroundHtml({ scheduling: false, code: 'tray_off' });
    expect(capable).toContain('ui-status-pill--success');
    expect(blocked).toContain('ui-status-pill--neutral');
  });
});

describe('personal bot workbench pane — routines', () => {
  const ctx = loadModule();

  it('shows timezone, missed-run policy and whether it ever ran', () => {
    const html = ctx.api.personalBotRoutinesHtml([
      {
        routineId: 'at_ab000001',
        title: '周报',
        enabled: true,
        timezone: 'Asia/Shanghai',
        missedRunPolicy: 'run_once',
        backgroundConfirmed: true,
        scheduleType: 'weekly',
        lastRunAt: '2026-11-23T01:00:00.000Z',
      },
      {
        routineId: 'at_ab000002',
        title: '日更',
        enabled: false,
        timezone: 'UTC',
        missedRunPolicy: 'skip',
        backgroundConfirmed: false,
        scheduleType: 'daily',
      },
    ]);
    expect(html).toContain('周报');
    expect(html).toContain('已启用');
    expect(html).toContain('Asia/Shanghai');
    expect(html).toContain('漏跑：补一次');
    expect(html).toContain('上次 2026-11-23 01:00');
    expect(html).toContain('已确认可后台触发');
    expect(html).toContain('日更');
    expect(html).toContain('已暂停');
    expect(html).toContain('还没运行过');
    expect(html).toContain('漏跑：跳过');
  });

  it('distinguishes an empty list from a read failure', () => {
    expect(ctx.api.personalBotRoutinesHtml([], {})).toContain('还没有为这个 Bot 建过例程');
    expect(ctx.api.personalBotRoutinesHtml([], { routinesError: 'boom' })).toContain('例程读取失败');
  });

  it('puts the routines section between the rules and the background line', () => {
    const html = ctx.api.personalBotWorkbenchBodyHtml({
      binding: { agentId: 'dev-progress', bot: { name: 'Bot' } },
      tasks: [],
      rules: [],
      routines: [],
      background: { scheduling: false, code: 'tray_off' },
    });
    expect(html.indexOf('已确认的规则')).toBeLessThan(html.indexOf('这个 Bot 的例程'));
    expect(html.indexOf('这个 Bot 的例程')).toBeLessThan(html.indexOf('关窗口会退出'));
  });
});

describe('personal bot workbench pane — delegation state', () => {
  const ctx = loadModule();

  it('shows the peer and a state that never overstates the outcome', () => {
    const pending = ctx.api.personalBotEvidenceHtml({
      data: { pages: [], snapshots: [], publishes: [], assets: [], delegation: { peerId: 'peer-abc', state: 'pending', protocolTaskId: 't1' } },
    });
    expect(pending).toContain('P3394 委派');
    expect(pending).toContain('peer-abc');
    expect(pending).toContain('等待对端回执');
    expect(pending).toContain('ui-status-pill--attention');

    const unconfirmed = ctx.api.personalBotEvidenceHtml({
      data: { pages: [], snapshots: [], publishes: [], assets: [], delegation: { peerId: 'peer-abc', state: 'awaiting_reconciliation', protocolTaskId: 't1' } },
    });
    expect(unconfirmed).toContain('结果待核对');
    // A timeout is never rendered as a success.
    expect(unconfirmed).not.toContain('ui-status-pill--success');
  });

  it('renders nothing when the task has no delegation', () => {
    const html = ctx.api.personalBotEvidenceHtml({
      data: { pages: [], snapshots: [], publishes: [], assets: [] },
    });
    expect(html).not.toContain('P3394 委派');
  });
});

describe('personal bot workbench pane — task actions', () => {
  const ctx = loadModule();

  it('recovers delivery through the existing action without requesting a new execution', async () => {
    const context = loadModule();
    await expect(context.api.runPersonalBotTaskAction('task-1', 'recover-result')).resolves.toBe(true);
    expect(context.open).toHaveBeenCalledExactlyOnceWith('cogseed.task.action', { taskId: 'task-1', action: 'recover-result' });
  });

  it('does not stop when confirmation is refused or unavailable', async () => {
    const context = loadModule();
    context.api.uiConfirm.mockResolvedValue(false);
    await expect(context.api.runPersonalBotTaskAction('task-1', 'abort')).resolves.toBe(false);
    context.api.uiConfirm = undefined;
    await expect(context.api.runPersonalBotTaskAction('task-1', 'abort')).resolves.toBe(false);
    expect(context.open).not.toHaveBeenCalled();
  });

  it('rejects duplicate actions while exposing progress, without optimistic cancellation', async () => {
    const context = loadModule();
    let complete!: (result: any) => void;
    context.open.mockImplementation(() => new Promise(resolve => { complete = resolve; }));
    const first = context.api.runPersonalBotTaskAction('task-1', 'recover-result');
    expect(context.api.personalBotTaskHtml({ taskId: 'task-1', status: 'completed', actions: { recoverResult: true } })).toContain('正在处理');
    await expect(context.api.runPersonalBotTaskAction('task-1', 'recover-result')).resolves.toBe(false);
    complete({ ok: true });
    await expect(first).resolves.toBe(true);
    expect(context.open).toHaveBeenCalledTimes(1);
  });

  it('drops late evidence after switching conversations, including returning to the same cid', async () => {
    const context = loadModule();
    let complete!: (result: any) => void;
    context.open.mockImplementation(() => new Promise(resolve => { complete = resolve; }));
    vm.runInContext("_personalBotPane.cid = 'conv-a'; _personalBotPane.version = 1", context.api);
    const loading = context.api.loadPersonalBotEvidence('task-a');
    vm.runInContext("_personalBotPane.cid = 'conv-a'; _personalBotPane.version = 3; _personalBotPane.evidence = {}", context.api);
    complete({ ok: true, pages: [{ url: 'https://example.com/old' }] });
    await loading;
    expect(vm.runInContext('Object.keys(_personalBotPane.evidence)', context.api)).toEqual([]);
  });

  it('fails closed if refreshing current authorization fails and recovers after a successful refresh', async () => {
    const context = loadModule();
    vm.runInContext("_personalBotPane.cid = 'conv-a'; _personalBotPane.binding = { agentId: 'bot-a', availability: { canSend: true } }", context.api);
    context.open.mockRejectedValueOnce(new Error('binding lookup failed'));
    await context.api.refreshPersonalBotWorkbench();
    expect(context.api.window.getPersonalBotConversationBinding('conv-a').availability).toEqual({ canSend: false, reason: 'unavailable' });
    context.open.mockImplementation(async (channel: string) => channel === 'personal_bot.binding'
      ? { ok: true, binding: { agentId: 'bot-a', availability: { canSend: true } } }
      : { ok: true, tasks: [], rules: [] });
    await context.api.refreshPersonalBotWorkbench();
    expect(context.api.window.getPersonalBotConversationBinding('conv-a').availability).toEqual({ canSend: true });
  });

  it('offers only the actions the task record allows', () => {
    const running = ctx.api.personalBotTaskHtml({
      taskId: 'cogseed-task-1', title: '跑着', status: 'running', outputs: [],
      actions: { abort: true, retry: false, resume: false, skip: false, recoverResult: false, archive: false },
    });
    expect(running).toContain('data-personal-bot-task-action="abort"');
    expect(running).not.toContain('data-personal-bot-task-action="retry"');
    expect(running).not.toContain('data-personal-bot-task-action="resume"');

    const failed = ctx.api.personalBotTaskHtml({
      taskId: 'cogseed-task-2', title: '失败了', status: 'failed', outputs: [],
      actions: { abort: false, retry: true, resume: false, skip: false, recoverResult: true, archive: false },
    });
    expect(failed).toContain('data-personal-bot-task-action="retry"');
    expect(failed).not.toContain('data-personal-bot-task-action="abort"');

    // A task with no action set renders no task buttons at all.
    const quiet = ctx.api.personalBotTaskHtml({ taskId: 'cogseed-task-3', title: 'x', status: 'completed', outputs: [], actions: {} });
    expect(quiet).not.toContain('data-personal-bot-task-action');
  });

  it('gives retry and resume a fresh task action request identifier', async () => {
    const c = loadModule();
    for (const action of ['retry', 'resume']) {
      await expect(c.api.runPersonalBotTaskAction('cogseed-task-1', action)).resolves.toBe(true);
      expect(c.open).toHaveBeenLastCalledWith('cogseed.task.action', {
        taskId: 'cogseed-task-1', action, requestId: expect.stringMatching(/^req-/),
      });
    }
    const requests = c.open.mock.calls.map((call: any[]) => call[1].requestId);
    expect(requests[0]).not.toBe(requests[1]);
  });

  it('sends the action through the existing task channel and never claims a result', async () => {
    const c = loadModule();
    c.api.renderPersonalBotEntry(baseAgent);
    const opened = await c.api.runPersonalBotTaskAction('cogseed-task-1', 'abort');
    expect(opened).toBe(true);
    expect(c.open).toHaveBeenCalledWith('cogseed.task.action', { taskId: 'cogseed-task-1', action: 'abort' });
    // No optimistic state write: the pane only re-reads (a no-op without a bound
    // conversation), so nothing here can claim the task is cancelled already.
    expect(c.setView).not.toHaveBeenCalled();
  });
});

describe('personal bot workbench pane — delegation', () => {
  const ctx = loadModule();

  it('explains that delegation is unavailable without a peer, before asking for anything', () => {
    const html = ctx.api.personalBotDelegationHtml({ peers: [], tasks: [{ taskId: 't1', title: '任务' }] });
    expect(html).toContain('还没有已接入的对端');
    expect(html).not.toContain('data-personal-bot-delegation-message');
  });

  it('asks for a task when the conversation has none', () => {
    const html = ctx.api.personalBotDelegationHtml({ peers: [{ agentId: 'p1', displayName: '对端一' }], tasks: [] });
    expect(html).toContain('还没有可以委派的任务');
  });

  it('names the task, the peer and the message box when it can delegate', () => {
    const html = ctx.api.personalBotDelegationHtml({
      peers: [{ agentId: 'p1', displayName: '对端一' }],
      tasks: [{ taskId: 'cogseed-task-1', title: '发版审计' }],
    });
    expect(html).toContain('委派任务：发版审计');
    expect(html).toContain('data-personal-bot-delegation-message');
    expect(html).toContain('data-personal-bot-delegate="cogseed-task-1"');
    expect(html).toContain('data-personal-bot-delegate-peer="p1"');
    expect(html).toContain('发给 对端一');
  });

  it('distinguishes a peer read failure', () => {
    expect(ctx.api.personalBotDelegationHtml({ peersError: 'boom', tasks: [{ taskId: 't1' }] }))
      .toContain('对端列表读取失败');
  });
});

describe('A4 routine entry and receipts',()=>{
  function ready(ctx:ReturnType<typeof loadModule>) {
    vm.runInContext(`_personalBotPane.cid='a4-cid';_personalBotPane.binding={agentId:'a4-owner'};_personalBotPane.routines=[{routineId:'a4-routine',enabled:true,missedRunPolicy:'ask',decision:{runKey:'["time","2026-11-23T01:00:00.000Z"]',plannedAtUtc:'2026-11-23T01:00:00.000Z',generation:3}}];`,ctx.api);
  }
  it('refuses replay without confirmation support and sends the displayed generation exactly once while pending',async()=>{
    const ctx=loadModule();ready(ctx);ctx.api.uiConfirm=undefined;
    expect(await ctx.api.replayPersonalBotRoutine('a4-routine')).toBe(false);expect(ctx.open).not.toHaveBeenCalled();
    let confirm!:(x:boolean)=>void;ctx.api.uiConfirm=vi.fn(()=>new Promise(r=>confirm=r));
    ctx.open.mockImplementation(async(channel:any)=>channel==='personal_bot.replay_routine'?{ok:true}:{routines:[]});
    const pending=ctx.api.replayPersonalBotRoutine('a4-routine');
    expect(await ctx.api.replayPersonalBotRoutine('a4-routine')).toBe(false);
    confirm(true);await pending;
    expect(ctx.open.mock.calls.filter(c=>c[0]==='personal_bot.replay_routine')).toEqual([['personal_bot.replay_routine',{routineId:'a4-routine',plannedAtUtc:'2026-11-23T01:00:00.000Z',generation:3,runKey:'["time","2026-11-23T01:00:00.000Z"]'}]]);
  });
  it.each(['assistant','account','visibility'])('discards late routine reads after %s disposal',async(kind)=>{
    const ctx=loadModule();ready(ctx);ctx.api.currentUserId='account-a';let finish!:(x:any)=>void;
    ctx.open.mockImplementation(()=>new Promise(r=>finish=r));const pending=ctx.api.refreshPersonalBotRoutines();
    if(kind==='assistant')vm.runInContext(`_personalBotPane.binding={agentId:'another'};_personalBotPane.version++;`,ctx.api);
    if(kind==='account')ctx.api.currentUserId='account-b';
    if(kind==='visibility'){ctx.api.document.hidden=true;for(const fn of ctx.docHandlers.visibilitychange||[])fn({});}
    vm.runInContext(`_personalBotPane.routines=[{routineId:'new-intent'}]`,ctx.api);
    finish({routines:[{routineId:'stale'}]});await pending;
    expect(vm.runInContext('_personalBotPane.routines[0].routineId',ctx.api)).toBe('new-intent');
  });
  it('uses the exact verified root stop action even with two tasks in one CID and never renders unknown as completed',async()=>{
    const ctx=loadModule();ready(ctx);
    vm.runInContext(`_personalBotPane.tasks=[{taskId:'wrong-same-cid',conversationId:'a4-cid',status:'running'},{taskId:'exact-root',conversationId:'a4-cid',status:'waiting_user'}];`,ctx.api);
    ctx.open.mockResolvedValue({ok:true});await ctx.api.runPersonalBotTaskAction('exact-root','abort');
    const stopInvocation=ctx.open.mock.calls.find(c=>c[0]==='cogseed.task.action');expect(stopInvocation?.[1]).toMatchObject({taskId:'exact-root',action:'abort'});
    const html=ctx.api.personalBotRoutinesHtml([{routineId:'a4',latestRun:{phase:'awaiting_reconciliation',lastKnownPhase:'completed'},ledgerIssues:[{line:1,reason:'corrupt'}]}],{});
    expect(html).toContain('personal_bot.routine_awaiting');expect(html).not.toContain('data-personal-bot-task="exact-root"');
  });
});


describe('A4 routine evidence visibility',()=>{
  function readyEvidence(ctx:ReturnType<typeof loadModule>,rootCid='evidence-b') {
    ctx.api.currentUserId='evidence-account';ctx.api.currentView='conversation';ctx.api.currentCid='evidence-a';
    vm.runInContext(`_personalBotPane.cid='evidence-a';_personalBotPane.section='routines';_personalBotPane.binding={agentId:'evidence-assistant'};_personalBotPane.routines=[{routineId:'evidence-routine',generation:3,latestRun:{runKey:'evidence-run',generation:3,phase:'completed',executionStatus:'completed',rootTaskId:'evidence-root',conversationId:${JSON.stringify(rootCid)}}}];`,ctx.api);
  }
  it.each(['evidence-a','evidence-b'])('renders the exact verified %s root body and retains it through current-CID refresh',async(rootCid)=>{
    const ctx=loadModule();readyEvidence(ctx,rootCid);
    ctx.open.mockImplementation(async(channel:any,payload:any)=>{
      if(channel==='cogseed.task.evidence')return {ok:true,pages:[{url:'https://example.com/exact-evidence-sentinel'}]};
      if(channel==='cogseed.task.conversation')return {conversationId:'evidence-a',tasks:[{taskId:'different-root',conversationId:'evidence-a',status:'running'}],roots:[]};
      if(channel==='personal_bot.list_rules')return {rules:[]};
      if(channel==='cogseed.session.read')return {collaboration:{task:{taskId:payload.taskId,conversationId:'evidence-a'}}};
      return {ok:true};
    });
    await ctx.api.loadPersonalBotEvidence('evidence-root',{routineId:'evidence-routine'});
    const html=()=>vm.runInContext('personalBotRoutinesHtml(_personalBotPane.routines,_personalBotPane)',ctx.api);
    expect(html()).toContain('https://example.com/exact-evidence-sentinel');
    await ctx.api.refreshPersonalBotWorkbench({refreshBinding:false});
    expect(html()).toContain('https://example.com/exact-evidence-sentinel');
    expect(ctx.open.mock.calls.filter(c=>c[0]==='cogseed.task.evidence')).toEqual([['cogseed.task.evidence',{taskId:'evidence-root'}]]);
  });
  it.each(['unknown','replacement','runKey','generation','account','assistant','pane','visibility'])('rejects a late routine evidence response after %s change',async(change)=>{
    const ctx=loadModule();readyEvidence(ctx);let finish!:(x:any)=>void;
    ctx.open.mockImplementation(()=>new Promise(r=>finish=r));const read=ctx.api.loadPersonalBotEvidence('evidence-root',{routineId:'evidence-routine'});
    if(change==='unknown')vm.runInContext(`_personalBotPane.routines[0].latestRun={runKey:'evidence-run',generation:3,phase:'awaiting_reconciliation'}`,ctx.api);
    if(change==='replacement')vm.runInContext(`_personalBotPane.routines[0].latestRun.rootTaskId='replacement-root'`,ctx.api);
    if(change==='runKey')vm.runInContext(`_personalBotPane.routines[0].latestRun.runKey='replacement-run'`,ctx.api);
    if(change==='generation')vm.runInContext(`_personalBotPane.routines[0].latestRun.generation=4`,ctx.api);
    if(change==='account')ctx.api.currentUserId='another-account';
    if(change==='assistant')vm.runInContext(`_personalBotPane.binding={agentId:'another-assistant'}`,ctx.api);
    if(change==='pane')vm.runInContext(`_personalBotPane.version++`,ctx.api);
    if(change==='visibility'){ctx.api.document.hidden=true;for(const fn of ctx.docHandlers.visibilitychange||[])fn({});}
    ctx.api._pbRenderPane();finish({ok:true,pages:[{url:'https://example.com/stale-evidence-sentinel'}]});await read;
    expect(vm.runInContext('_personalBotPane.evidence["evidence-root"]?.data',ctx.api)).toBeUndefined();
  });
  it('does not fetch an unknown routine root and preserves ordinary task evidence invalidation and toggle semantics',async()=>{
    const ctx=loadModule();readyEvidence(ctx);
    vm.runInContext(`_personalBotPane.routines[0].latestRun={phase:'awaiting_reconciliation'};_personalBotPane.tasks=[{taskId:'ordinary-root',conversationId:'evidence-a',status:'running'}]`,ctx.api);
    let evidenceReads=0;ctx.open.mockImplementation(async(channel:any,payload:any)=>{
      if(channel==='cogseed.task.evidence'){evidenceReads++;return {ok:true,pages:[{url:'https://example.com/ordinary-'+evidenceReads}]};}
      if(channel==='cogseed.task.conversation')return {conversationId:'evidence-a',tasks:[{taskId:'ordinary-root',conversationId:'evidence-a',status:'running'}]};
      if(channel==='cogseed.session.read')return {collaboration:{task:{taskId:payload.taskId,conversationId:'evidence-a'}}};
      return {rules:[]};
    });
    await ctx.api.loadPersonalBotEvidence('evidence-root',{routineId:'evidence-routine'});expect(evidenceReads).toBe(0);
    await ctx.api.loadPersonalBotEvidence('ordinary-root');ctx.api._pbInvalidateEvidence('ordinary-root');await ctx.api.refreshPersonalBotWorkbench({refreshBinding:false});
    expect(vm.runInContext('_personalBotPane.evidence["ordinary-root"].data.pages[0].url',ctx.api)).toBe('https://example.com/ordinary-2');
    await ctx.api.loadPersonalBotEvidence('ordinary-root');expect(evidenceReads).toBe(2);expect(vm.runInContext('_personalBotPane.evidence["ordinary-root"]',ctx.api)).toBeUndefined();
  });
});


describe('A4 routine snapshot ownership',()=>{
  const bPath='/synthetic/routine-b-only/screenshot.png';
  async function readySnapshot(ctx:ReturnType<typeof loadModule>) {
    ctx.api.currentUserId='snapshot-account';ctx.api.currentView='conversation';ctx.api.currentCid='snapshot-a';
    vm.runInContext(`_personalBotPane.cid='snapshot-a';_personalBotPane.section='routines';_personalBotPane.binding={agentId:'snapshot-assistant'};_personalBotPane.routines=[{routineId:'snapshot-routine',generation:3,latestRun:{runKey:'snapshot-run',generation:3,phase:'completed',executionStatus:'completed',rootTaskId:'snapshot-root',conversationId:'snapshot-b'}}];`,ctx.api);
    ctx.open.mockResolvedValue({ok:true,snapshots:[{kind:'screenshot',path:bPath,exists:true}]});
    await ctx.api.loadPersonalBotEvidence('snapshot-root',{routineId:'snapshot-routine'});
    ctx.api.window.openSideBrowser=vi.fn(()=>true);
  }
  function snapshotButton(ctx:ReturnType<typeof loadModule>,task=false) {
    const html=task?vm.runInContext(`personalBotTaskHtml({taskId:'plain-root',status:'completed'},_personalBotPane.evidence['plain-root'])`,ctx.api):vm.runInContext('personalBotRoutinesHtml(_personalBotPane.routines,_personalBotPane)',ctx.api);
    const tag=html.match(/<button[^>]*data-personal-bot-snapshot=[^>]*>/)?.[0];
    expect(tag,'actual evidence renderer must produce a screenshot button').toBeTruthy();
    const attrs:Record<string,string>=Object.fromEntries(Array.from(tag!.matchAll(/([a-zA-Z0-9_-]+)="([^"]*)"/g),m=>[m[1],m[2]]));
    const target={attrs,getAttribute:(key:string)=>attrs[key]??null,hasAttribute:(key:string)=>key in attrs,closest:(selector:string):any=>selector==='[data-personal-bot-snapshot]'?target:null};
    return target;
  }
  function clickSnapshot(ctx:ReturnType<typeof loadModule>,target:ReturnType<typeof snapshotButton>) {
    return Promise.all((ctx.docHandlers.click||[]).map(fn=>fn({target,preventDefault(){}})));
  }
  it('uses verified root CID B for stat and preview while the pane stays on A',async()=>{
    const ctx=loadModule();await readySnapshot(ctx);const target=snapshotButton(ctx);
    ctx.open.mockImplementation(async(channel:any,payload:any)=>channel==='workspace.statPath'&&payload.cid==='snapshot-b'?{exists:true,isFile:true,path:payload.path}:{exists:false});
    await clickSnapshot(ctx,target);
    expect(ctx.open).toHaveBeenLastCalledWith('workspace.statPath',{cid:'snapshot-b',path:bPath});
    expect(ctx.api.window.openSideBrowser).toHaveBeenCalledWith(bPath,'',{cid:'snapshot-b'});
    expect(vm.runInContext('_personalBotPane.cid',ctx.api)).toBe('snapshot-a');expect(ctx.toast).not.toHaveBeenCalled();
  });
  it('preserves current legal CID for an ordinary task screenshot',async()=>{
    const ctx=loadModule();await readySnapshot(ctx);
    await ctx.api.loadPersonalBotEvidence('plain-root');const target=snapshotButton(ctx,true);
    ctx.open.mockImplementation(async(_channel:any,payload:any)=>({exists:true,isFile:true,path:payload.path}));
    await clickSnapshot(ctx,target);
    expect(ctx.open).toHaveBeenLastCalledWith('workspace.statPath',{cid:'snapshot-a',path:bPath});
    expect(ctx.api.window.openSideBrowser).toHaveBeenCalledWith(bPath,'',{cid:'snapshot-a'});
  });
  it.each(['unknown','root','cid','runKey','generation','account','assistant','pane','visibility','view','close','invalidated'].map((change,index)=>[change,index%2===0] as const))('discards deferred stat after %s without preview or stale feedback',async(change,exists)=>{
    const ctx=loadModule();await readySnapshot(ctx);const target=snapshotButton(ctx);let finish!:(x:any)=>void;
    ctx.open.mockImplementation(()=>new Promise(r=>finish=r));const pending=clickSnapshot(ctx,target);
    if(change==='unknown')vm.runInContext(`_personalBotPane.routines[0].latestRun={phase:'awaiting_reconciliation'}`,ctx.api);
    if(change==='root')vm.runInContext(`_personalBotPane.routines[0].latestRun.rootTaskId='replacement-root'`,ctx.api);
    if(change==='cid')vm.runInContext(`_personalBotPane.routines[0].latestRun.conversationId='replacement-cid'`,ctx.api);
    if(change==='runKey')vm.runInContext(`_personalBotPane.routines[0].latestRun.runKey='replacement-run'`,ctx.api);
    if(change==='generation')vm.runInContext(`_personalBotPane.routines[0].latestRun.generation=4`,ctx.api);
    if(change==='account')ctx.api.currentUserId='another-account';
    if(change==='assistant')vm.runInContext(`_personalBotPane.binding={agentId:'another-assistant'}`,ctx.api);
    if(change==='pane')vm.runInContext('_personalBotPane.version++',ctx.api);
    if(change==='visibility'){ctx.api.document.hidden=true;for(const fn of ctx.docHandlers.visibilitychange||[])fn({});}
    if(change==='view'){ctx.api.currentView='agents';for(const fn of ctx.windowHandlers['cogseed:view-changed']||[])fn({detail:{view:'agents'}});}
    if(change==='close')await ctx.api.loadPersonalBotEvidence('snapshot-root',{routineId:'snapshot-routine'});
    if(change==='invalidated')ctx.api._pbInvalidateEvidence('snapshot-root');
    ctx.api._pbRenderPane();finish({exists,isFile:exists,path:bPath});await pending;
    expect(ctx.api.window.openSideBrowser).not.toHaveBeenCalled();expect(ctx.toast).not.toHaveBeenCalled();
  });
  it('refuses an expired marked button before stat and never falls back to pane A',async()=>{
    const ctx=loadModule();await readySnapshot(ctx);const target=snapshotButton(ctx);ctx.open.mockClear();
    vm.runInContext(`_personalBotPane.routines[0].latestRun={phase:'awaiting_reconciliation'}`,ctx.api);ctx.api._pbRenderPane();
    await clickSnapshot(ctx,target);expect(ctx.open).not.toHaveBeenCalled();expect(ctx.api.window.openSideBrowser).not.toHaveBeenCalled();expect(ctx.toast).not.toHaveBeenCalled();
  });
  it('does not take a modified DOM CID as preview authority',async()=>{
    const ctx=loadModule();await readySnapshot(ctx);const target=snapshotButton(ctx);target.attrs['data-personal-bot-snapshot-cid']='snapshot-a';ctx.open.mockClear();
    await clickSnapshot(ctx,target);expect(ctx.open).not.toHaveBeenCalled();expect(ctx.api.window.openSideBrowser).not.toHaveBeenCalled();expect(ctx.toast).not.toHaveBeenCalled();
  });
});


// Current-run inspector: public page rendering + existing IPC/action seams.
// Production Electron fixture separately exercises native disclosure/keyboard/layout.
describe('personal bot on-demand current-run inspector', () => {
  const older = { taskId: 'older-root', rootTaskId: 'older-root', title: 'Earlier request',
    createdAt: '2026-12-02T08:00:00Z', updatedAt: '2026-12-02T12:00:00Z',
    status: 'waiting_user', actions: { abort: true }, children: [] };
  const child = { taskId: 'newer-child', rootTaskId: 'current-root', parentTaskId: 'current-root',
    agentId: 'policy', title: 'Policy check', status: 'waiting_user',
    createdAt: '2026-12-02T13:00:00Z', actions: { abort: true } };
  const root = { taskId: 'current-root', rootTaskId: 'current-root', title: 'Review this expense',
    status: 'running', createdAt: '2026-12-02T09:00:00Z', updatedAt: '2026-12-02T09:01:00Z',
    actions: { abort: true }, children: [child] };
  const binding = { agentId: 'owner', bot: { name: 'Expense assistant' }, spaceName: 'Default space' };

  function render(ctx: ReturnType<typeof loadModule>, overrides: any = {}) {
    return ctx.api.personalBotWorkbenchBodyHtml({ cid: 'conv-a', section: 'tasks', binding,
      tasks: [child, older, root], roots: [older, root], peers: [{ agentId: 'peer' }],
      process: { task: root, actors: [{ taskId: child.taskId, actorId: 'policy', displayName: 'Policy assistant' }],
        lastProgress: { taskId: root.taskId, labelKey: 'run_center.progress_tool_started', toolName: 'read_file' } },
      ...overrides });
  }

  it('shows only the newest root before closed disclosures, with real progress and collaborator attention', () => {
    const ctx = loadModule();
    const html = render(ctx);
    const primary = html.split('<details')[0];
    expect(primary).toContain(root.title);
    expect(primary).toContain('运行中');
    expect(primary).toContain('read_file');
    expect(primary).toContain('Policy assistant');
    expect(primary).toContain('data-personal-bot-reply="newer-child"');
    expect(primary).toContain('data-personal-bot-task-action="abort" data-personal-bot-task="current-root"');
    expect(primary).not.toContain(older.title);
    expect(primary).not.toContain('默认空间');
    expect(primary).not.toContain('可执行');
    expect(primary).not.toContain('data-personal-bot-delegate=');
    expect(html).toContain('data-personal-bot-disclosure="history"');
    expect(html).toContain('data-personal-bot-reply="older-root"');
    expect(html).toContain('data-personal-bot-evidence="older-root"');
    expect(html).not.toMatch(/<details[^>]* open/);
    expect(html.match(/data-personal-bot-task-id="current-root"/g)).toHaveLength(1);
    expect(html.match(/data-personal-bot-task-id="older-root"/g)).toHaveLength(1);
  });

  it.each([
    ['completed', {}, '已完成'],
    ['waiting_user', { abort: true }, '待确认'],
    ['failed', { retry: true, recoverResult: true }, '失败'],
  ])('keeps %s and only recorded next actions in the primary card', (status, actions, label) => {
    const ctx = loadModule();
    const task = { ...root, status, actions, children: [], outputs: [],
      ...(status === 'failed' ? { resultDeliveryState: 'pending-recovery' } : {}) };
    const html = render(ctx, { tasks: [task], roots: [task], process: null });
    const primary = html.split('<details')[0];
    expect(primary).toContain(label);
    expect(primary).not.toContain('暂无已交付产物');
    expect(primary).not.toContain('read_file');
    expect(primary).not.toContain('Policy assistant');
    expect(primary).not.toContain('%');
    if (status === 'waiting_user') expect(primary).toContain('data-personal-bot-reply="current-root"');
    if (status === 'failed') {
      expect(primary).toContain('data-personal-bot-task-action="retry"');
      expect(primary).toContain('data-personal-bot-task-action="recover-result"');
      expect(primary).toContain('结果尚未送达会话');
    }
    expect(html).toContain('data-personal-bot-evidence="current-root"');
    expect(html).toContain('data-personal-bot-delegate="current-root"');
  });

  it('keeps actual published outputs visible and stale process facts out of the current summary', () => {
    const ctx = loadModule();
    const task = { ...root, children: [], outputs: [{ receiptRef: 'receipt', name: 'Review.md' }] };
    const html = render(ctx, { roots: [task], tasks: [task], process: { task: older,
      actors: [{ actorId: 'foreign-id', displayName: 'Foreign actor' }],
      lastProgress: { labelKey: 'run_center.progress_tool_started', toolName: 'foreign_tool' } } });
    const primary = html.split('<details')[0];
    expect(primary).toContain('data-personal-bot-output="receipt"');
    expect(primary).toContain('Review.md');
    expect(primary).not.toContain('foreign_tool');
    expect(primary).not.toContain('Foreign actor');
  });

  it('does not fill an empty inspector with dispatch, binding headers or invented progress', () => {
    const ctx = loadModule();
    const html = render(ctx, { roots: [], tasks: [], process: null });
    expect(html).toContain('还没有任务');
    expect(html).not.toContain('默认空间');
    expect(html).not.toContain('data-personal-bot-delegation-message');
    expect(html).not.toContain('运行中');
    expect(html).not.toContain('%');
  });
});


// Real renderer i18n + on-disk dictionary bundle, rather than the entry harness's
// label stubs. This is the synchronous preload shape after a fresh main starts.
describe('current-run inspector loaded locales and generic titles', () => {
  function localizedPage(lang: 'en' | 'zh') {
    const ctx = loadModule();
    const en = JSON.parse(fs.readFileSync(path.resolve(__dirname, '../../src/renderer/locales/en.json'), 'utf8'));
    const table = JSON.parse(fs.readFileSync(path.resolve(__dirname, '../../src/renderer/locales/' + lang + '.json'), 'utf8'));
    ctx.api.createLogger = () => ({ warn() {} });
    ctx.api.document.querySelectorAll = () => [];
    ctx.api.document.documentElement = { setAttribute() {} };
    ctx.api.window.__cogseedI18nBoot = { lang, tables: { en, [lang]: table } };
    vm.runInContext(fs.readFileSync(path.resolve(__dirname, '../../src/renderer/modules/i18n.js'), 'utf8'), ctx.api);
    const render = (title: string, titleKey = 'run_center.task_kind_agent_conversation') => {
      const task = { taskId: 'current-localized', rootTaskId: 'current-localized', title, titleKey,
        status: 'completed', createdAt: '2026-12-02T09:00:00Z', actions: {}, children: [] };
      const old = { ...task, taskId: 'old-localized', rootTaskId: 'old-localized', title: 'Earlier request',
        createdAt: '2026-12-01T09:00:00Z' };
      return ctx.api.personalBotWorkbenchBodyHtml({ section: 'tasks', binding: { agentId: 'owner' },
        roots: [old, task], tasks: [old, task] });
    };
    return { ctx, table, render };
  }

  it.each(['en', 'zh'] as const)('renders real loaded %s disclosure labels without raw translation keys', lang => {
    const { table, render } = localizedPage(lang);
    const html = render('Exact recorded expense request');
    expect(html).toContain(table['personal_bot.execution_details']);
    expect(html).toContain(table['personal_bot.task_history']);
    expect(html).not.toContain('personal_bot.execution_details');
    expect(html).not.toContain('personal_bot.task_history');
    expect(html).toContain('Exact recorded expense request');
  });

  it.each(['en', 'zh'] as const)('uses only a localized current-task fallback for generic host titles in %s', lang => {
    const { table, render } = localizedPage(lang);
    const fallback = lang === 'zh' ? '当前任务' : 'Current task';
    for (const title of ['Conversation task', 'Agent conversation', 'CogSeed task', '',
      table['run_center.task_kind_agent_conversation']]) {
      const primary = render(title).split('<details')[0];
      expect(primary).toContain(fallback);
      if (title) expect(primary).not.toContain('>' + title + '</span>');
      expect(primary).not.toContain('current-localized</span>');
    }
    for (const title of ['Review expense report', 'Conversation task review', '智能体会话记录整理']) {
      const primary = render(title).split('<details')[0];
      expect(primary).toContain(title);
      expect(primary).not.toContain('>' + fallback + '</span>');
    }
  });
});

describe('task operations consolidated into run and collaboration', () => {
  it('keeps task controls and historical replies inside one closed operations disclosure', () => {
    const ctx = loadModule();
    const root = { taskId: 'operations-root', rootTaskId: 'operations-root', title: 'Current expense', status: 'running',
      createdAt: '2026-12-02T09:00:00Z', actions: { abort: true }, children: [] };
    const old = { ...root, taskId: 'operations-old', rootTaskId: 'operations-old', title: 'Prior request', status: 'waiting_user',
      createdAt: '2026-12-01T09:00:00Z' };
    const html = ctx.api.personalBotWorkbenchBodyHtml({ cid: 'operations-cid', section: 'tasks',
      binding: { agentId: 'owner' }, roots: [old, root], tasks: [old, root], peers: [{ agentId: 'peer' }] }, { operations: true });
    expect(html).toContain('data-personal-bot-disclosure="operations"');
    expect(html.split('<details')[0]).not.toContain('Current expense');
    expect(html).toContain('data-personal-bot-task="operations-root"');
    expect(html).toContain('data-personal-bot-reply="operations-old"');
    expect(html).toContain('data-personal-bot-delegation-message');
  });
  it('does not add an empty current-task panel to the proof view', () => {
    const ctx = loadModule();
    expect(ctx.api.personalBotWorkbenchBodyHtml({ section: 'tasks', binding: { agentId: 'owner' }, roots: [], tasks: [] }, { operations: true })).toBe('');
  });
});
