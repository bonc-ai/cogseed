import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { runInNewContext } from 'node:vm';
import { createRequire } from 'node:module';
import { describe, expect, it, vi } from 'vitest';

const source = resolve(__dirname, '../../src/renderer/modules/personal-bot-directory.js');
const { uiAccordion } = createRequire(import.meta.url)('../../src/renderer/modules/ui-structure.js');

function fixture({ isEmpty = false, initialUserId = 'fixture-user', sessionGroups = [{ space_id: null, space_name: null, total: 1, next_offset: null,
  sessions: [{ conversation_id: 'past-conversation', title: 'Past work' }] }] as any[] } = {}) {
  const nodes = new Map(
    ['personal-bot-nav', 'personal-bot-choices', 'personal-bot-directory-body', 'personal-bot-directory-header',
      'personal-bot-shelf', 'personal-bot-shelf-list', 'conversation-list']
      .map(id => [id, { innerHTML: '', replaceChildren() { this.innerHTML = ''; } }]),
  );
  const bot = { agent_id: 'research', name: 'Research Bot', enabled: true };
  let threadActive = false;
  let threadCaptured: any = null;
  const select = vi.fn((_view?: string, _cid?: any, opts?: any) => {
    if (!opts?.personalBotThread) { threadActive = false; threadCaptured = null; }
  });
  const setSpace = vi.fn();
  let recipient: { kind: string; id?: string } = { kind: 'commander' };
  const setRecipient = vi.fn((_target: string, value: { kind: string; id?: string }) => { recipient = value; });
  const threadOpen = vi.fn();
  const open = vi.fn(async () => ({ conversation_id: 'new-conversation' }));
  const invoke = vi.fn(async (channel: string, payload?: any): Promise<any> => {
    if (channel === 'personal_bot.list_bots') return { ok: true, bots: isEmpty ? [] : [bot] };
    if (channel === 'agents.create_personal_assistant') return { ok: true, agent: { agent_id: 'first-helper' } };
    if (payload?.grouped) return { ok: true, groups: structuredClone(sessionGroups) };
    return { ok: true, sessions: [{ conversation_id: 'next-conversation', title: 'Older work' }] };
  });
  let settleModal: (value?: unknown) => void = () => {};
  const modal = Object.assign(new Promise(resolve => { settleModal = resolve; }), {
    setBusy: vi.fn(), setFeedback: vi.fn(), update: vi.fn(), close: vi.fn(() => settleModal(true)),
  });
  const showForm = vi.fn((_options: any) => modal);
  const handlers: Record<string, (event: unknown) => void> = {};
  const windowHandlers: Record<string, (event: any) => void> = {};
  const context = {
    currentView: 'personal-bots',
    currentUserId: initialUserId,
    currentCid: null as string | null,
    _conversationListLocalGeneration: 0,
    conversations: [
      { conversation_id: 'ordinary', title: 'Ordinary work' },
      { conversation_id: 'group', title: 'Group work', kind: 'group', space_id: 'sp_marketing' },
      { conversation_id: 'past-conversation', title: 'Past work', personal_bot_agent_id: 'research' },
    ],
    _sidebarSpaces: [{ space_id: 'sp_marketing', name: 'Marketing' }],
    document: {
      getElementById: (id: string) => nodes.get(id),
      addEventListener(name: string, callback: (event: unknown) => void) { handlers[name] = callback; },
    },
    window: { cogseed: { invoke },
      addEventListener: (name: string, callback: (event: unknown) => void) => { windowHandlers[name] = callback; },
      openPersonalBotWorkbench: open, setNewChatSpaceId: setSpace,
      personalBotThread: {
        open: vi.fn((botArg: any, spaceArg: any) => {
          threadOpen(botArg, spaceArg);
          threadActive = true;
          threadCaptured = { assistantId: botArg?.agent_id, spaceId: spaceArg ?? null };
        }),
        active: () => threadActive,
        capture: () => (threadActive ? threadCaptured : null),
      },
      getNewChatSpaceId: () => null as string | null,
      getPersonalBotConversationBinding: (_cid: string) => null as any,
      switchNewTaskDraftContext: vi.fn((id: string | null) => {
        setRecipient('new-chat', id ? { kind: 'agent', id } : { kind: 'commander' });
      }), },
    setChatRecipient: setRecipient,
    getChatRecipient: () => recipient,
    uiButton: (opts: {label: string; attrs?: Record<string, string>}) =>
      `<button ${Object.entries(opts.attrs || {}).map(([k,v]) => `${k}="${v}"`).join(' ')}>${opts.label}</button>`,
    uiIconButton: (opts: {label: string; attrs?: Record<string, string>}) =>
      `<button aria-label="${opts.label}" ${Object.entries(opts.attrs || {}).map(([key, value]) => `${key}="${value}"`).join(' ')}></button>`,
    uiFormModal: showForm,
    renderAvatarButtonHtml: (_icon: string, _color: string, opts: any) => `<button>${opts.button.label}</button>`,
    closeAvatarPicker: vi.fn(),
    uiForm: (opts: any) => '<form>' + opts.fields.join('') + '</form>',
    uiField: (opts: any) => `<label>${opts.label}</label><${opts.control.kind} id="${opts.id}">${opts.control.value}</${opts.control.kind}>`,
    uiPageHeader: () => '<h1>Personal Bots</h1>',
    uiEmptyState: (opts: {title: string}) => opts.title,
    uiAccordion,
    t: (key: string) => key,
    _pbEsc: (value: string) => value,
    setView: select,
  };
  (context as any)._appendConversationSlice = (rows: any[]) => { context.conversations.push(...rows); };
  runInNewContext(readFileSync(source, 'utf8'), context);
  const click = (selector: string, value = '') => handlers.click({
    target: { closest: (other: string) => selector === other ? { getAttribute: () => value } : null },
  });
  const view = (value: string) => {
    context.currentView = value;
    threadActive = false;
    threadCaptured = null;
    windowHandlers['cogseed:view-changed']({ detail: { view: value } });
  };
  const pickRecipient = (value: { kind: string; id?: string }) => {
    setRecipient('new-chat', value);
    windowHandlers['cogseed:recipient-changed']({ detail: { target: 'new-chat' } });
  };
  return Object.assign(context, { nodes, click, select, open, threadOpen, invoke, showForm, view, pickRecipient, setSpace, setRecipient, windowHandlers, modal, settleModal,
    setThreadActive(value: boolean) { threadActive = value; if (!value) threadCaptured = null; } });
}

describe('personal Bot directory', () => {
  it('offers a default assistant and groups only eligible ordinary history without rewriting any row', async () => {
    const app = fixture({ isEmpty: true });
    app.conversations.push({ conversation_id: 'dedicated', title: 'Dedicated', personal_bot_agent_id: 'research' } as any);
    app.conversations.push({ conversation_id: 'collaboration', title: 'Multi member', kind: 'normal', agent_ids: ['a','b'] } as any);
    const before = structuredClone(app.conversations);
    await (app.window as any).loadPersonalBotDirectory();
    const value = (app.window as any).getDefaultAssistantContext();
    expect(value).toMatchObject({ active: true, bot: { agent_id: 'commander', is_default: true } });
    const html = app.nodes.get('conversation-list')!.innerHTML;
    expect(html).toContain('Ordinary work'); expect(html).not.toContain('Group work');
    expect(html).not.toContain('Multi member'); expect(html).not.toContain('Dedicated');
    expect(app.conversations).toEqual(before);
    expect(app.invoke.mock.calls.some(([channel]) => /create|update|open/.test(channel))).toBe(false);
    expect(app.nodes.get('personal-bot-choices')!.innerHTML).not.toContain('personal_bot.start_general');
  });

  it('returns to the default assistant in the source space while retaining unrelated drafts', async () => {
    const app = fixture({ isEmpty: true }); await (app.window as any).loadPersonalBotDirectory();
    app.conversations.push({conversation_id:'finance-old',title:'Finance old',space_id:'finance'} as any);
    app.currentCid = 'finance-old'; app.view('conversation'); app.view('connections'); app.currentCid = null;
    app.window.getNewChatSpaceId = () => 'unrelated';
    await (app.window as any).navigateDefaultAssistant();
    expect(app.select).toHaveBeenLastCalledWith('conversation','finance-old');
    expect(app.window.switchNewTaskDraftContext).not.toHaveBeenCalled();
  });

  it('prepares the default assistant through its old route and never calls the native Bot open service', async () => {
    const app = fixture({ isEmpty: true }); await (app.window as any).loadPersonalBotDirectory();
    expect((app.window as any).prepareTaskConversation('commander','finance')).toBe(true);
    expect(app.window.switchNewTaskDraftContext).toHaveBeenCalledWith(null,'finance');
    expect(app.setSpace).toHaveBeenLastCalledWith('finance');
    expect(app.getChatRecipient()).toEqual({kind:'commander'});
    expect(app.open).not.toHaveBeenCalled();
    expect(app.invoke.mock.calls.some(([channel,payload]) => channel.startsWith('personal_bot.') && payload?.agentId === 'commander')).toBe(false);
  });

  it('keeps unclassified and group history reachable through the existing history list', async () => {
    const app = fixture({ isEmpty: true }); await (app.window as any).loadPersonalBotDirectory();
    app.click('[data-personal-bot-directory-all]');
    expect(app.nodes.get('conversation-list')!.innerHTML).toContain('Group work');
    expect((app.window as any).getDefaultAssistantContext().active).toBe(false);
    app.currentUserId='another-user';
    expect((app.window as any).getPersonalBotResourceContext()).toBeNull();
  });

  it('retains a conversation space across resource pages instead of adopting another assistant draft space', async () => {
    const app = fixture(); await (app.window as any).loadPersonalBotDirectory('research', { retargetDraft: false });
    app.setRecipient('new-chat', { kind: 'agent', id: 'different-draft-owner' });
    app.window.getNewChatSpaceId = () => 'unrelated-draft-space';
    app.currentCid = 'research-chat';
    app.window.getPersonalBotConversationBinding = cid => cid === 'research-chat' ? { agentId: 'research', spaceId: 'research-space' } : null;
    app.view('conversation'); app.view('connections'); app.currentCid = null;
    expect((app.window as any).getPersonalBotResourceContext()).toEqual({ agentId: 'research', spaceId: 'research-space' });
    app.view('contexts');
    expect((app.window as any).getPersonalBotResourceContext()).toEqual({ agentId: 'research', spaceId: 'research-space' });
    app.currentUserId = 'another-user';
    expect((app.window as any).getPersonalBotResourceContext()).toBeNull();
  });

  it('retains the actual assistant draft space when leaving a prepared draft', async () => {
    const app = fixture(); await (app.window as any).loadPersonalBotDirectory('research', { retargetDraft: false });
    app.currentView = 'new-chat';
    app.windowHandlers['cogseed:view-changed']({ detail: { view: 'new-chat', preserveTaskContext: true } });
    app.setRecipient('new-chat', { kind: 'agent', id: 'research' });
    app.window.getNewChatSpaceId = () => 'draft-space';
    app.view('connections');
    expect((app.window as any).getPersonalBotResourceContext()).toEqual({ agentId: 'research', spaceId: 'draft-space' });
  });


  it('carries the cold creation receipt through A/B directory selection and draft preparation', async () => {
    const app = fixture({ sessionGroups: [] }); await (app.window as any).loadPersonalBotDirectory();
    app.currentView = 'new-chat';
    app.click('[data-personal-bot-create-assistant]');
    await app.showForm.mock.calls[0][0].onSubmit({ currentTarget: {
      querySelector: (selector: string) => ({ value: selector.includes('name') ? '冷缓存助手' : 'Purpose' }),
    } });
    await (app.window as any).navigatePersonalBot('research');
    await (app.window as any).navigatePersonalBot('first-helper');
    expect(app.getChatRecipient()).toEqual({ kind: 'agent', id: 'first-helper', name: '冷缓存助手' });
    expect(app.window.switchNewTaskDraftContext).toHaveBeenLastCalledWith('first-helper', null,
      { agent_id: 'first-helper', name: '冷缓存助手', userId: 'fixture-user' });
    expect(app.invoke.mock.calls.filter(([channel]) => channel === 'agents.create_personal_assistant')).toHaveLength(1);
    expect(app.invoke.mock.calls.some(([channel]) => channel === 'agents.list')).toBe(false);
    expect((app.window as any).getNewTaskAssistant()).toEqual({ agent_id: 'first-helper', name: '冷缓存助手' });
  });

  it.each(['success', 'failure'])('ignores an old-account directory %s without requiring a replacement load', async (outcome) => {
    const app = fixture(); let finish!: (value: any) => void;
    app.invoke.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const pending = (app.window as any).loadPersonalBotDirectory();
    app.currentUserId = 'second-user'; app.currentView = 'new-chat';
    app.pickRecipient({ kind: 'agent', id: 'second-helper' });
    app.setRecipient.mockClear();
    finish(outcome === 'success' ? { ok: true, bots: [{ agent_id: 'old-helper', name: 'Old private helper', icon: 'old-avatar' }] } : { ok: false });
    await pending;
    const value = (app.window as any).getPersonalBotShellContext();
    expect(value.bots).toEqual([]); expect(value.selected).toBeNull();
    expect(value.state).toBe('loading'); expect(app.setRecipient).not.toHaveBeenCalled();
    expect(app.nodes.get('personal-bot-shelf-list')!.innerHTML).not.toContain('Old private helper');
  });

  it.each(['success', 'failure'])('keeps the newer account directory after a late old-account %s', async (outcome) => {
    const app = fixture(); let finish!: (value: any) => void;
    app.invoke.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const pending = (app.window as any).loadPersonalBotDirectory();
    app.currentUserId = 'second-user';
    app.invoke.mockResolvedValueOnce({ ok: true, bots: [{ agent_id: 'second-helper', name: 'Second helper' }] });
    await (app.window as any).loadPersonalBotDirectory();
    const before = (app.window as any).getPersonalBotShellContext();
    finish(outcome === 'success' ? { ok: true, bots: [{ agent_id: 'old-helper' }] } : { ok: false });
    await pending;
    expect((app.window as any).getPersonalBotShellContext()).toEqual(before);
  });

  it.each(['success', 'failure'])('ignores old-account history %s before it can append rows or change state', async (outcome) => {
    const app = fixture(); let finish!: (value: any) => void;
    app.invoke.mockResolvedValueOnce({ ok: true, bots: [{ agent_id: 'research', name: 'Old helper' }] });
    app.invoke.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const pending = (app.window as any).loadPersonalBotDirectory();
    for (let i = 0; i < 8; i++) await Promise.resolve();
    expect(typeof finish).toBe('function'); // history IPC has started
    app.currentUserId = 'second-user';
    const before = structuredClone(app.conversations);
    finish(outcome === 'success' ? { ok: true, groups: [{ space_id: null, sessions: [{ conversation_id: 'private-old-row' }] }] } : { ok: false });
    await pending;
    expect(app.conversations).toEqual(before);
    expect((app.window as any).getPersonalBotShellContext()).toEqual({ bots: [], selected: null, state: 'loading' });
  });

  it.each(['success', 'failure'])('does not append or render a late old-account history page %s', async (outcome) => {
    const app = fixture({ sessionGroups: [{ space_id: null, total: 8, next_offset: 1,
      sessions: [{ conversation_id: 'first-row', title: 'First' }] }] });
    await (app.window as any).loadPersonalBotDirectory();
    let finish!: (value: any) => void;
    app.invoke.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    app.click('[data-personal-bot-directory-more]');
    app.currentUserId = 'second-user';
    app.invoke.mockResolvedValueOnce({ ok: true, bots: [{ agent_id: 'second-helper', name: 'Second helper' }] });
    await (app.window as any).loadPersonalBotDirectory();
    const before = structuredClone(app.conversations);
    const html = app.nodes.get('conversation-list')!.innerHTML;
    finish(outcome === 'success' ? { ok: true, sessions: [{ conversation_id: 'private-old-page' }] } : { ok: false });
    for (let i = 0; i < 8; i++) await Promise.resolve();
    expect(app.conversations).toEqual(before);
    expect(app.nodes.get('conversation-list')!.innerHTML).toBe(html);
    expect((app.window as any).getPersonalBotShellContext().selected.agent_id).toBe('second-helper');
  });

  it('keeps a saved identity when the form closes while shelf addition is pending', async () => {
    const app = fixture(); await (app.window as any).loadPersonalBotDirectory();
    app.click('[data-personal-bot-create-assistant]');
    const submit = app.showForm.mock.calls[0][0].onSubmit;
    let finish!: (value: any) => void;
    app.invoke.mockResolvedValueOnce({ ok: true, agent: { agent_id: 'saved-before-close' } });
    app.invoke.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const pending = submit({ currentTarget: { querySelector: () => ({ value: 'Saved helper' }) } });
    for (let i = 0; i < 8; i++) await Promise.resolve();
    expect(typeof finish).toBe('function');
    app.settleModal(); await Promise.resolve(); app.view('connections'); app.select.mockClear();
    finish({ ok: true }); await pending;
    expect(app.select).not.toHaveBeenCalled(); expect(app.window.switchNewTaskDraftContext).not.toHaveBeenCalled();
    expect((app.window as any).getPersonalBotShellContext().bots).toContainEqual(expect.objectContaining({ agent_id: 'saved-before-close' }));
    expect(app.invoke.mock.calls.filter(([channel]) => channel === 'agents.create_personal_assistant')).toHaveLength(1);
  });

  it('refreshes Use identity data without changing a mounted source draft recipient', async () => {
    const app = fixture(); app.currentView = 'new-chat'; app.pickRecipient({ kind: 'agent', id: 'source-agent' });
    app.setRecipient.mockClear();
    await (app.window as any).loadPersonalBotDirectory('research', { retargetDraft: false });
    expect(app.getChatRecipient()).toEqual({ kind: 'agent', id: 'source-agent' });
    expect(app.setRecipient).not.toHaveBeenCalled(); expect(app.window.switchNewTaskDraftContext).not.toHaveBeenCalled();
  });

  it('retries shelf failure with the saved identity and finds it after reloading', async () => {
    const app = fixture(); await (app.window as any).loadPersonalBotDirectory();
    app.click('[data-personal-bot-create-assistant]');
    const submit = app.showForm.mock.calls[0][0].onSubmit;
    app.invoke.mockResolvedValueOnce({ ok: true, agent: { agent_id: 'saved-helper', name: 'Saved helper' } });
    app.invoke.mockResolvedValueOnce({ ok: false });
    const event = { currentTarget: { querySelector: () => ({ value: 'Saved helper' }) } };
    await submit(event);
    expect(app.modal.setFeedback).toHaveBeenLastCalledWith('personal_bot.create_open_failed');
    expect(app.select).not.toHaveBeenCalled();
    await submit(event);
    expect(app.invoke.mock.calls.filter(([channel]) => channel === 'agents.create_personal_assistant')).toHaveLength(1);
    app.invoke.mockResolvedValueOnce({ ok: true, bots: [{ agent_id: 'saved-helper', name: 'Saved helper' }] });
    await (app.window as any).loadPersonalBotDirectory('saved-helper');
    expect((app.window as any).getPersonalBotShellContext().selected.agent_id).toBe('saved-helper');
    expect(app.window.switchNewTaskDraftContext).toHaveBeenLastCalledWith('saved-helper', null, { agent_id: 'saved-helper', name: 'Saved helper', userId: 'fixture-user' });
  });

  it('lets a new user create the first assistant without visiting settings or running a model', async () => {
    const app = fixture({ isEmpty: true });
    await (app.window as any).loadPersonalBotDirectory();
    expect(app.nodes.get('personal-bot-nav')?.innerHTML).toBe('');
    expect(app.nodes.get('personal-bot-choices')?.innerHTML).toContain('data-personal-bot-create-assistant');
    app.click('[data-personal-bot-create-assistant]', 'materials');
    const form = app.showForm.mock.calls[0][0];
    const name = '社区活动助手 · 体验验收';
    await form.onSubmit({ currentTarget: {
      querySelector: (selector: string) => ({ value: selector.includes('name') ? name : selector.includes('instructions') ? 'Use my files and return a source-linked checklist.' : 'Organize my files' }),
    } });
    expect(app.invoke).toHaveBeenCalledWith('agents.create_personal_assistant', {
      name, description: 'Organize my files', instructions: 'Use my files and return a source-linked checklist.', icon: 'squirrel-classic', color: 'mint',
    });
    expect(app.open).not.toHaveBeenCalled();
    expect(app.select).toHaveBeenLastCalledWith('new-chat', null, { preserveTaskContext: true });
    expect(app.window.switchNewTaskDraftContext).toHaveBeenLastCalledWith('first-helper', null, { agent_id: 'first-helper', name: expect.any(String), userId: 'fixture-user' });
    expect((app.window as any).getPersonalBotShellContext().bots.some((bot: any) => bot.agent_id === 'first-helper')).toBe(true);
    expect(app.select).not.toHaveBeenCalledWith('connections');
    expect(app.invoke.mock.calls.some(([method]) => /^model|send/i.test(method))).toBe(false);
  });

  it('separates an introduction from executable work requirements without a reuse selector or pretend starter skills', async () => {
    const app = fixture();
    await (app.window as any).loadPersonalBotDirectory();
    app.click('[data-personal-bot-create-assistant]');
    const form = app.showForm.mock.calls[0][0];
    expect(form.bodyHtml).toContain('personal_bot.create_introduction');
    expect(form.bodyHtml).toContain('personal_bot.create_instructions');
    expect(form.bodyHtml).not.toContain('data-personal-bot-create-template');
    expect(form.bodyHtml).not.toContain('baseAgent');
    const values: Record<string, string> = {
      '#personal-bot-create-name': '财务核对助手',
      '#personal-bot-create-purpose': '整理我的月度报销材料',
      '#personal-bot-create-instructions': '先核对单据。缺少凭证时列出待补件，不代替人工审批。',
    };
    await form.onSubmit({ currentTarget: { querySelector: (id: string) => ({ value: values[id] }) } });
    expect(app.invoke).toHaveBeenCalledWith('agents.create_personal_assistant', expect.objectContaining({
      description: values['#personal-bot-create-purpose'], instructions: values['#personal-bot-create-instructions'],
    }));
    expect(app.open).not.toHaveBeenCalled();
  });

  it('keeps one create request in flight and preserves entered identity after a rejected name', async () => {
    const app = fixture();
    await (app.window as any).loadPersonalBotDirectory();
    app.click('[data-personal-bot-create-assistant]');
    const submit = app.showForm.mock.calls[0][0].onSubmit;
    let finish: (v: any) => void = () => {};
    app.invoke.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const event = { currentTarget: { querySelector: (id: string) => ({ value: id.includes('name') ? '我的报销助手' : '核对我提供的报销材料' }) } };
    const pending = submit(event);
    await submit(event);
    expect(app.invoke.mock.calls.filter(([method]) => method === 'agents.create_personal_assistant')).toHaveLength(1);
    finish({ ok: false, code: 'E_AGENT_NAME_INVALID' });
    await pending;
    expect(app.modal.setFeedback).toHaveBeenLastCalledWith('personal_bot.create_name_invalid');
    expect(app.modal.close).not.toHaveBeenCalled();
    expect(app.open).not.toHaveBeenCalled();
    await submit(event);
    expect(app.invoke.mock.calls.filter(([method]) => method === 'agents.create_personal_assistant')).toHaveLength(2);
    expect(app.invoke).toHaveBeenCalledWith('agents.create_personal_assistant', expect.objectContaining({ name: '我的报销助手', description: '核对我提供的报销材料' }));
  });

  it('reuses the saved assistant receipt when preparing its draft fails', async () => {
    const app = fixture();
    await (app.window as any).loadPersonalBotDirectory();
    app.click('[data-personal-bot-create-assistant]');
    const submit = app.showForm.mock.calls[0][0].onSubmit;
    const event = { currentTarget: { querySelector: (id: string) => ({ value: id.includes('name') ? 'Saved helper' : 'Saved purpose' }) } };
    app.window.switchNewTaskDraftContext.mockImplementationOnce(() => { throw new Error('temporary render error'); });
    await submit(event);
    expect(app.modal.setFeedback).toHaveBeenLastCalledWith('personal_bot.create_open_failed');
    expect(app.modal.close).not.toHaveBeenCalled();
    await submit(event);
    expect(app.invoke.mock.calls.filter(([method]) => method === 'agents.create_personal_assistant')).toHaveLength(1);
    expect(app.window.switchNewTaskDraftContext).toHaveBeenLastCalledWith('first-helper', null, { agent_id: 'first-helper', name: expect.any(String), userId: 'fixture-user' });
    expect(app.open).not.toHaveBeenCalled();
    expect(app.modal.close).toHaveBeenCalledWith(true, 'created');
  });

  it('keeps an assistant saved after cancel without creating a chat or navigating away', async () => {
    const app = fixture();
    await (app.window as any).loadPersonalBotDirectory();
    app.click('[data-personal-bot-create-assistant]');
    const submit = app.showForm.mock.calls[0][0].onSubmit;
    let finish: (v: any) => void = () => {};
    app.invoke.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const pending = submit({ currentTarget: { querySelector: () => ({ value: 'Cancelled helper' }) } });
    app.settleModal();
    await Promise.resolve();
    app.select.mockClear();
    finish({ ok: true, agent: { agent_id: 'cancelled-helper', name: 'Cancelled helper', enabled: true } });
    await pending;
    expect(app.select).not.toHaveBeenCalled();
    expect(app.open).not.toHaveBeenCalled();
    expect((app.window as any).getPersonalBotShellContext().bots.some((bot: any) => bot.agent_id === 'cancelled-helper')).toBe(true);
  });

  it('does not adopt a creation response after the active account changes', async () => {
    const app = fixture();
    await (app.window as any).loadPersonalBotDirectory();
    app.click('[data-personal-bot-create-assistant]');
    const submit = app.showForm.mock.calls[0][0].onSubmit;
    let finish: (v: any) => void = () => {};
    app.invoke.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const pending = submit({ currentTarget: { querySelector: () => ({ value: 'First account helper' }) } });
    app.currentUserId = 'different-user';
    app.select.mockClear();
    finish({ ok: true, agent: { agent_id: 'first-account-helper', name: 'First account helper' } });
    await pending;
    expect(app.select).not.toHaveBeenCalled();
    expect((app.window as any).getPersonalBotShellContext().bots.some((bot: any) => bot.agent_id === 'first-account-helper')).toBe(false);
  });

  it('gives the task sidebar and start page their own entrance before showing saved Bot history', async () => {
    const app = fixture();
    expect(app.nodes.get('personal-bot-nav')?.innerHTML).toBe('');
    expect(app.nodes.get('personal-bot-choices')?.innerHTML).toContain('data-personal-bot-general-starter');
    app.click('[data-personal-bot-directory-open]');
    expect(app.select).toHaveBeenCalledWith('personal-bots');

    await (app.window as any).loadPersonalBotDirectory();
    expect(app.nodes.get('personal-bot-directory-body')?.innerHTML).toContain('Research Bot');
    await vi.waitFor(() => expect(app.nodes.get('personal-bot-directory-body')?.innerHTML).toContain('Past work'));
    app.click('[data-personal-bot-directory-session]', 'past-conversation');
    expect(app.select).toHaveBeenCalledWith('conversation', 'past-conversation');
    expect(app.open).not.toHaveBeenCalled();

    app.click('[data-personal-bot-directory-new]');
    expect(app.select).toHaveBeenLastCalledWith('new-chat', null, { preserveTaskContext: true });
    expect(app.setSpace).toHaveBeenLastCalledWith(null);
    expect(app.open).not.toHaveBeenCalled();
  });

  it('shows default and independent spaces as peer groups without automatically opening a chat', async () => {
    const app = fixture({ sessionGroups: [
      { space_id: null, space_name: null, total: 1, next_offset: null,
        sessions: [{ conversation_id: 'default-chat', title: 'Everyday questions' }] },
      { space_id: 'sp_marketing', space_name: 'Marketing <team>', total: 1, next_offset: null,
        sessions: [{ conversation_id: 'marketing-chat', title: 'Event expenses' }] },
      { space_id: 'sp_engineering', space_name: 'Engineering', total: 1, next_offset: null,
        sessions: [{ conversation_id: 'engineering-chat', title: 'Equipment expenses' }] },
    ] });
    await (app.window as any).loadPersonalBotDirectory();
    expect(app.invoke).toHaveBeenCalledWith('personal_bot.list_sessions', { agentId: 'research', grouped: true, limit: 6 });
    for (const node of ['personal-bot-directory-body', 'conversation-list']) {
      const html = app.nodes.get(node)!.innerHTML;
      expect(html.match(/class="ui-accordion__item"/g)).toHaveLength(3);
      expect(html).toContain('personal_bot.default_space');
      expect(html).toContain('Marketing &lt;team&gt;');
      expect(html).toContain('Engineering');
    }
    expect(app.open).not.toHaveBeenCalled();
    app.click('[data-personal-bot-directory-session]', 'engineering-chat');
    expect(app.select).toHaveBeenCalledWith('conversation', 'engineering-chat');
    app.click('[data-personal-bot-directory-new]', 'sp_marketing');
    expect(app.select).toHaveBeenLastCalledWith('new-chat', null, { preserveTaskContext: true });
    expect(app.setSpace).toHaveBeenLastCalledWith('sp_marketing');
    expect(app.open).not.toHaveBeenCalled();
  });

  it('paginates within one group and keeps its existing history on failure and retry', async () => {
    const app = fixture({ sessionGroups: [
      { space_id: null, space_name: null, total: 0, next_offset: null, sessions: [] },
      { space_id: 'sp_marketing', space_name: 'Marketing', total: 2, next_offset: 1,
        sessions: [{ conversation_id: 'past-conversation', title: 'Past work' }] },
    ] });
    await (app.window as any).loadPersonalBotDirectory();
    app.invoke.mockRejectedValueOnce(new Error('offline'));
    app.click('[data-personal-bot-directory-more]', 'sp_marketing');
    await vi.waitFor(() => expect(app.nodes.get('personal-bot-directory-body')!.innerHTML)
      .toContain('personal_bot.refresh'));
    expect(app.nodes.get('personal-bot-directory-body')!.innerHTML).toContain('Past work');
    app.click('[data-personal-bot-directory-more]', 'sp_marketing');
    await vi.waitFor(() => expect(app.nodes.get('personal-bot-directory-body')!.innerHTML).toContain('Older work'));
    expect(app.invoke).toHaveBeenLastCalledWith('personal_bot.list_sessions', {
      agentId: 'research', spaceId: 'sp_marketing', limit: 6, offset: 1,
    });
    expect(app.nodes.get('conversation-list')!.innerHTML).toContain('Older work');
    app.click('[data-personal-bot-directory-session]', 'next-conversation');
    expect(app.select).toHaveBeenCalledWith('conversation', 'next-conversation');
  });

  it('opens the single assistant main thread in the current space without creating a conversation', async () => {
    const app = fixture();
    await (app.window as any).loadPersonalBotDirectory();
    app.currentView = 'conversation';
    app.currentCid = 'past-conversation';
    app.window.getPersonalBotConversationBinding = () => ({ spaceId: 'sp_marketing' });
    await (app.window as any).navigatePersonalBot('research');
    expect(app.threadOpen).toHaveBeenLastCalledWith(
      expect.objectContaining({ agent_id: 'research' }),
      'sp_marketing',
    );
    expect(app.select).not.toHaveBeenCalled();
    expect(app.open).not.toHaveBeenCalled();
  });

  it('switches cleanly between the single assistant thread and all-conversation browsing', async () => {
    const app = fixture();
    await (app.window as any).loadPersonalBotDirectory();
    app.currentView = 'conversation';
    app.currentCid = 'past-conversation';
    app.window.getPersonalBotConversationBinding = () => ({ agentId: 'research', spaceId: null });
    app.view('conversation');
    (app.window as any).browseAllTaskConversations();
    await (app.window as any).navigatePersonalBot('research');
    expect(app.threadOpen).toHaveBeenLastCalledWith(expect.objectContaining({ agent_id: 'research' }), null);
    (app.window as any).browseAllTaskConversations();
    app.setThreadActive(false);
    expect((app.window as any).getPersonalBotShellContext().selected).toBeNull();
  });

  it('opens the selected assistant main thread directly without duplicating session-list fetches', async () => {
    const app = fixture();
    app.invoke.mockResolvedValueOnce({ ok: true, bots: [
      { agent_id: 'research', name: 'Research', enabled: true },
      { agent_id: 'policy', name: 'Policy', enabled: true },
    ] });
    await (app.window as any).loadPersonalBotDirectory();
    app.view('new-chat');
    app.pickRecipient({ kind: 'agent', id: 'research' });
    await Promise.resolve();
    expect((app.window as any).getNewTaskAssistant()?.agent_id).toBe('research');
    const before = app.invoke.mock.calls.length;
    await (app.window as any).navigatePersonalBot('policy');
    expect(app.threadOpen).toHaveBeenLastCalledWith(expect.objectContaining({ agent_id: 'policy' }), null);
    expect((app.window as any).getNewTaskAssistant()?.agent_id).toBe('policy');
    expect(app.invoke.mock.calls.length).toBe(before);
    expect(app.open).not.toHaveBeenCalled();
  });

  it('hides the duplicate per-assistant sidebar list while the single main thread is active', async () => {
    const app = fixture();
    await (app.window as any).loadPersonalBotDirectory();
    await (app.window as any).navigatePersonalBot('research');
    expect(app.nodes.get('conversation-list')!.innerHTML).toBe('');
    expect(app.open).not.toHaveBeenCalled();
  });

  it('keeps all-conversation browsing independent of a delayed binding event and uses the selected space for explicit new task', async () => {
    const app = fixture();
    await (app.window as any).loadPersonalBotDirectory();
    app.currentView = 'conversation';
    app.currentCid = 'past-conversation';
    app.window.getPersonalBotConversationBinding = () => ({ agentId: 'research', spaceId: 'sp_marketing' });
    (app.window as any).startTaskInCurrentContext();
    expect(app.window.switchNewTaskDraftContext).toHaveBeenLastCalledWith('research', 'sp_marketing', { agent_id: 'research', name: 'Research Bot', userId: 'fixture-user' });
    (app.window as any).browseAllTaskConversations();
    app.windowHandlers['personal-bot:conversation']({ detail: { cid: 'past-conversation', agentId: 'research' } });
    expect((app.window as any).getPersonalBotShellContext().selected).toBeNull();
    expect(app.nodes.get('conversation-list')!.innerHTML).toContain('Group work');
    (app.window as any).startTaskInCurrentContext();
    expect(app.window.switchNewTaskDraftContext).toHaveBeenLastCalledWith(null, 'sp_marketing');
  });

  it('defaults empty spaces closed and nonempty spaces open', async () => {
    const app = fixture({ sessionGroups: [
      { space_id: null, total: 0, next_offset: null, sessions: [] },
      { space_id: 'sp_marketing', space_name: 'Marketing', total: 1, next_offset: null,
        sessions: [{ conversation_id: 'work' }] },
    ] });
    await (app.window as any).loadPersonalBotDirectory();
    const details = app.nodes.get('conversation-list')!.innerHTML.match(/<details[^>]*>/g)!;
    expect(details[0]).not.toMatch(/ open(?:[ >])/);
    expect(details[1]).toMatch(/ open(?:[ >])/);
  });

  it('keeps default history separate and preserves the explicit all-history browser and assistant filter', async () => {
    const app = fixture();
    await (app.window as any).loadPersonalBotDirectory();
    app.view('new-chat');
    const allHtml = app.nodes.get('conversation-list')!.innerHTML;
    expect(allHtml).toContain('personal_bot.default_space');
    expect(allHtml).toContain('Marketing');
    expect(allHtml).toContain('Ordinary work');
    expect(allHtml).not.toContain('Group work');
    expect(allHtml).not.toContain('Past work');
    expect(allHtml).toContain('data-personal-bot-directory-all');
    expect((app.window as any).getNewTaskAssistant()).toBeNull();
    expect(app.nodes.get('personal-bot-choices')!.innerHTML).not.toContain('personal-bot-task-assistant');
    await (app.window as any).navigatePersonalBot('research');
    expect(app.threadOpen).toHaveBeenLastCalledWith(expect.objectContaining({ agent_id: 'research' }), null);
    app.setThreadActive(false);
    (app.window as any).startTaskInCurrentContext();
    await vi.waitFor(() => expect((app.window as any).getNewTaskAssistant()?.agent_id).toBe('research'));
    app.click('[data-personal-bot-directory-all]');
    expect((app.window as any).getNewTaskAssistant()).toBeNull();
    expect(app.nodes.get('conversation-list')!.innerHTML).toContain('Group work');
    app.click('[data-personal-bot-directory-select]', 'research');
    app.click('[data-personal-bot-start-general]');
    expect((app.window as any).getNewTaskAssistant()).toBeNull();
    expect(app.nodes.get('conversation-list')!.innerHTML).not.toContain('Group work');
    expect(app.open).not.toHaveBeenCalled();
    expect(app.invoke.mock.calls.some(([method]) => method === 'personal_bot.open')).toBe(false);
  });

  it('uses the composer recipient as the single in-page assistant selection without creating a conversation', async () => {
    const app = fixture();
    await (app.window as any).loadPersonalBotDirectory();
    app.view('new-chat');
    app.pickRecipient({ kind: 'agent', id: 'research' });
    await vi.waitFor(() => expect((app.window as any).getNewTaskAssistant()?.agent_id).toBe('research'));
    expect(app.nodes.get('conversation-list')!.innerHTML).not.toContain('Group work');
    app.pickRecipient({ kind: 'agent', id: 'ordinary-agent' });
    expect((app.window as any).getNewTaskAssistant()).toBeNull();
    expect(app.getChatRecipient()).toEqual({ kind: 'agent', id: 'ordinary-agent' });
    expect(app.nodes.get('conversation-list')!.innerHTML).toContain('Group work');
    app.pickRecipient({ kind: 'agent', id: 'research' });
    await vi.waitFor(() => expect((app.window as any).getNewTaskAssistant()?.agent_id).toBe('research'));
    app.pickRecipient({ kind: 'commander' });
    expect((app.window as any).getNewTaskAssistant()).toBeNull();
    expect(app.invoke.mock.calls.some(([method]) => method === 'personal_bot.open')).toBe(false);
  });

  it('does not downgrade a known disabled assistant selection to an ordinary conversation', async () => {
    const app = fixture();
    app.invoke.mockImplementationOnce(async () => ({ ok: true,
      bots: [{ agent_id: 'research', name: 'Research Bot', enabled: false }] }));
    await (app.window as any).loadPersonalBotDirectory();
    app.view('new-chat');
    app.pickRecipient({ kind: 'agent', id: 'research' });
    expect((app.window as any).getNewTaskAssistant()?.agent_id).toBe('research');
    expect(app.invoke.mock.calls.some(([method]) => method === 'personal_bot.open')).toBe(false);
  });

  it('honors a composer selection made while the assistant list is still loading', async () => {
    const app = fixture();
    let finish: (value: unknown) => void = () => {};
    app.invoke.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const loading = (app.window as any).loadPersonalBotDirectory();
    app.view('new-chat');
    app.pickRecipient({ kind: 'agent', id: 'research' });
    finish({ ok: true, bots: [{ agent_id: 'research', name: 'Research Bot', enabled: true }] });
    await loading;
    await vi.waitFor(() => expect((app.window as any).getNewTaskAssistant()?.agent_id).toBe('research'));
    await vi.waitFor(() => expect(app.nodes.get('conversation-list')!.innerHTML).toContain('Past work'));
    expect(app.invoke.mock.calls.some(([method]) => method === 'personal_bot.open')).toBe(false);
  });

  it('does not restore a stale assistant filter when its history finishes after new task was clicked', async () => {
    const app = fixture();
    await (app.window as any).loadPersonalBotDirectory();
    let finish: (value: unknown) => void = () => {};
    app.invoke.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    app.click('[data-personal-bot-directory-select]', 'research');
    app.view('new-chat');
    finish({ ok: true, groups: [{ space_id: null, sessions: [{ conversation_id: 'stale', title: 'Stale history' }],
      total: 1, next_offset: null }] });
    await Promise.resolve();
    await Promise.resolve();
    expect((app.window as any).getNewTaskAssistant()).toBeNull();
    expect(app.nodes.get('conversation-list')!.innerHTML).toContain('Ordinary work');
    expect(app.nodes.get('conversation-list')!.innerHTML).not.toContain('Group work');
    expect(app.nodes.get('conversation-list')!.innerHTML).not.toContain('Stale history');
    expect(app.open).not.toHaveBeenCalled();
  });

  it('pages ordinary and group histories within their own spaces without creating conversations', async () => {
    const app = fixture();
    await (app.window as any).loadPersonalBotDirectory();
    app.conversations.push(...Array.from({ length: 8 }, (_, index) => ({
      conversation_id: 'older-' + index, title: 'Older ' + index,
    })));
    app.view('new-chat');
    expect(app.nodes.get('conversation-list')!.innerHTML).not.toContain('Older 7');
    app.click('[data-personal-bot-directory-more]');
    expect(app.nodes.get('conversation-list')!.innerHTML).toContain('Older 7');
    expect(app.nodes.get('conversation-list')!.innerHTML).not.toContain('Group work');
    app.click('[data-personal-bot-directory-all]');
    expect(app.nodes.get('conversation-list')!.innerHTML).toContain('Group work');
    expect(app.open).not.toHaveBeenCalled();
  });

  it('refreshes filtered history after a conversation is deleted instead of keeping a ghost row', async () => {
    const app = fixture();
    await (app.window as any).loadPersonalBotDirectory();
    app.invoke.mockResolvedValueOnce({ ok: true, groups: [
      { space_id: null, space_name: null, total: 0, next_offset: null, sessions: [] },
    ] });
    app._conversationListLocalGeneration++;
    app.conversations = app.conversations.filter(row => row.conversation_id !== 'past-conversation');
    (app.window as any).renderTaskConversationList();
    await vi.waitFor(() => expect(app.nodes.get('conversation-list')!.innerHTML).not.toContain('Past work'));
    expect(app.invoke).toHaveBeenLastCalledWith('personal_bot.list_sessions', { agentId: 'research', grouped: true, limit: 6 });
    expect(app.open).not.toHaveBeenCalled();
  });

  it('shares older assistant rows with the canonical conversation cache without losing other conversation types', async () => {
    const app = fixture({ sessionGroups: [{ space_id: 'sp_marketing', space_name: 'Marketing', total: 1,
      next_offset: null, sessions: [{ conversation_id: 'older-assistant', title: 'Older assistant work' }] }] });
    await (app.window as any).loadPersonalBotDirectory();
    expect(app.conversations.find(row => row.conversation_id === 'older-assistant')).toMatchObject({
      personal_bot_agent_id: 'research', space_id: 'sp_marketing',
    });
    app.view('new-chat');
    expect(app.nodes.get('conversation-list')!.innerHTML).not.toContain('Older assistant work');
    app.click('[data-personal-bot-directory-all]');
    expect(app.nodes.get('conversation-list')!.innerHTML).toContain('Older assistant work');
    expect(app.nodes.get('conversation-list')!.innerHTML).toContain('Group work');
    expect(app.open).not.toHaveBeenCalled();
  });
});

describe('unified task conversation creation', () => {
  const conversationSource = readFileSync(resolve(__dirname, '../../src/renderer/modules/conversation.js'), 'utf8');
  const helper = conversationSource.slice(conversationSource.indexOf('async function _createNewTaskConversation('),
    conversationSource.indexOf('async function _submitNewChatIntent('));

  function creationFixture() {
    const invoke = vi.fn(async () => ({ ok: true, conversation_id: 'bound-chat' }));
    const apiFetch = vi.fn(async () => ({ json: async () => ({ ok: true, conversation: { conversation_id: 'ordinary-chat' } }) }));
    const context = { window: { cogseed: { invoke } }, apiFetch, t: (key: string) => key };
    const create = runInNewContext(helper + '\n_createNewTaskConversation', context);
    return { create, invoke, apiFetch };
  }

  it('creates a bound conversation in the explicit space only at submission', async () => {
    const app = creationFixture();
    const result = await app.create('research', 'sp_marketing');
    expect(app.invoke).toHaveBeenCalledWith('personal_bot.open', { agentId: 'research', mode: 'new', spaceId: 'sp_marketing' });
    expect(result.conversation).toEqual({ conversation_id: 'bound-chat', personal_bot_agent_id: 'research', space_id: 'sp_marketing' });
    expect(app.apiFetch).not.toHaveBeenCalled();
  });

  it('keeps default-space assistant binding separate from ordinary chat creation', async () => {
    const app = creationFixture();
    await app.create('research', '');
    expect(app.invoke).toHaveBeenCalledWith('personal_bot.open', { agentId: 'research', mode: 'new', spaceId: null });
    app.invoke.mockClear();
    await app.create(undefined, 'sp_marketing');
    expect(app.apiFetch).toHaveBeenCalledWith('/api/conversations/create', expect.objectContaining({
      body: JSON.stringify({ kind: 'normal', spaceId: 'sp_marketing' }),
    }));
    expect(app.invoke).not.toHaveBeenCalled();
  });

  it('does not fall back to an ordinary conversation when assistant creation is rejected', async () => {
    const app = creationFixture();
    app.invoke.mockResolvedValueOnce({ ok: false, error: 'agent_outside_space' } as any);
    await expect(app.create('research', 'sp_marketing')).rejects.toThrow('agent_outside_space');
    expect(app.apiFetch).not.toHaveBeenCalled();
  });
});


describe('account directory automatic startup', () => {
  it('loads once after boot resolves an empty uid and displays existing assistants', async () => {
    const app = fixture({ initialUserId: '' });
    expect(app.invoke).not.toHaveBeenCalled();
    app.currentUserId = 'resolved-user';
    let finish!: (value: any) => void;
    app.invoke.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    app.view('new-chat'); app.view('new-chat');
    expect(app.invoke.mock.calls.filter(([channel]) => channel === 'personal_bot.list_bots')).toHaveLength(1);
    expect((app.window as any).getPersonalBotShellContext().state).toBe('loading');
    finish({ ok: true, bots: [{ agent_id: 'resolved-helper', name: 'Resolved helper' }] });
    await new Promise<void>(resolve => setImmediate(resolve));
    expect((app.window as any).getPersonalBotShellContext()).toMatchObject({ state: 'ready',
      bots: [{ agent_id: 'resolved-helper' }] });
    expect(app.nodes.get('personal-bot-shelf-list')!.innerHTML).toContain('Resolved helper');
    app.view('auto');
    expect(app.invoke.mock.calls.filter(([channel]) => channel === 'personal_bot.list_bots')).toHaveLength(1);
    expect(app.select).not.toHaveBeenCalled(); expect(app.open).not.toHaveBeenCalled();
  });

  it('starts a fresh account directory once and ignores the previous account late response', async () => {
    const app = fixture(); let finishOld!: (value: any) => void; let finishNew!: (value: any) => void;
    app.invoke.mockImplementationOnce(() => new Promise(resolve => { finishOld = resolve; }));
    app.view('new-chat');
    expect(app.invoke.mock.calls.filter(([channel]) => channel === 'personal_bot.list_bots')).toHaveLength(1);
    app.currentUserId = 'second-user';
    app.invoke.mockImplementationOnce(() => new Promise(resolve => { finishNew = resolve; }));
    app.view('auto'); app.view('auto');
    expect(app.invoke.mock.calls.filter(([channel]) => channel === 'personal_bot.list_bots')).toHaveLength(2);
    expect((app.window as any).getPersonalBotShellContext().bots).toEqual([]);
    finishNew({ ok: true, bots: [{ agent_id: 'second-helper', name: 'Second account helper' }] });
    await new Promise<void>(resolve => setImmediate(resolve));
    const before = (app.window as any).getPersonalBotShellContext();
    expect(before).toMatchObject({ state: 'ready', bots: [{ agent_id: 'second-helper' }] });
    finishOld({ ok: true, bots: [{ agent_id: 'private-old-helper', name: 'Old account helper' }] });
    await new Promise<void>(resolve => setImmediate(resolve));
    expect((app.window as any).getPersonalBotShellContext()).toEqual(before);
    const html = app.nodes.get('personal-bot-shelf-list')!.innerHTML;
    expect(html).toContain('Second account helper'); expect(html).not.toContain('Old account helper');
    expect(app.select).not.toHaveBeenCalled(); expect(app.open).not.toHaveBeenCalled();
  });
});

it('switches from a default conversation through resources to a native assistant in the same space',async()=>{
  const app=fixture({sessionGroups:[{space_id:'finance',space_name:'Finance',total:1,next_offset:null,sessions:[{conversation_id:'native-finance',title:'Native finance'}]}]});
  await (app.window as any).loadPersonalBotDirectory();
  app.conversations.push({conversation_id:'legacy-finance',title:'Legacy finance',space_id:'finance'} as any);
  app.currentCid='legacy-finance';app.view('conversation');app.view('connections');app.currentCid=null;
  app.window.getNewChatSpaceId=()=> 'unrelated-draft';
  await (app.window as any).navigatePersonalBot('research');
  expect(app.threadOpen).toHaveBeenLastCalledWith(expect.objectContaining({ agent_id: 'research' }), 'finance');
});
