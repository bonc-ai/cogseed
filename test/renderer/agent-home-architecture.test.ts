import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import vm from 'node:vm';
import { describe, expect, it, vi } from 'vitest';

const read = (name: string) => readFileSync(resolve(__dirname, '../../src/renderer', name), 'utf8');
const zh = JSON.parse(read('locales/zh.json'));
function page() {
  const node = () => ({ innerHTML: '', hidden: false, dataset: {}, style: {}, classList: { add() {}, remove() {} }, querySelectorAll: () => [], addEventListener() {} });
  const grid = node(), empty = node();
  const nodes = new Map([['agents-grid', grid], ['agents-empty', empty]]);
  const context: any = {
    currentUserId: 'fixture', currentCid: 'bound-chat',
    document: { getElementById: (id: string) => nodes.get(id) || null },
    createLogger: () => ({ info() {}, warn() {}, error() {} }),
    getLang: () => 'zh', t: (key: string, vars: any = {}) => Object.entries(vars).reduce((s, [k, v]) => s.replaceAll(`{${k}}`, String(v)), zh[key] || key),
    escapeHtml: (value: any) => String(value ?? '').replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('"', '&quot;'),
    normalizeDisplayText: (value: any) => String(value || ''),
    normalizeCatalogSource: (value: string) => value === 'builtin' ? 'marketplace' : value,
    pickDesc: (a: any) => a.description_zh || a.description || '',
    renderAvatarHtml: () => '<span></span>',
    _resolveCategoryLabel: () => '', _generalCategoryLabel: () => '通用',
    _knownCategoryCodes: () => new Set(['general']), _effectiveCategoryCode: (code: string) => code || 'general',
    setView: vi.fn(), setChatRecipient: vi.fn(), setChatUseSelection: vi.fn(), uiAlert: vi.fn(),
    setTimeout: () => 0, clearTimeout() {},
  };
  const invoke = vi.fn(async () => ({}));
  context.window = { addEventListener() {}, removeEventListener() {}, cogseed: { invoke },
    prepareTaskConversation: vi.fn(() => true), getPersonalBotShellContext: () => ({ selected: { agent_id: 'mine', enabled: true } }),
    getPersonalBotConversationBinding: () => ({ agentId: 'mine', spaceId: 'finance' }), getNewChatSpaceId: () => null };
  vm.createContext(context);
  for (const file of ['ui-button', 'ui-status', 'ui-structure', 'ui-empty', 'agents']) vm.runInContext(read(`modules/${file}.js`), context);
  context.uiButton = context.window.uiButton; context.uiIconButton = context.window.uiIconButton; context.uiAccordion = context.window.uiAccordion;
  context._ensureAgentsSearchControl = () => {};
  context._agentsEnsureCatalog = () => {};
  context._renderAgentsChrome = () => {};
  context._agentsCatalogLayout = () => ({ tail: [], kept: new Map(), notInstalled: [] });
  const agents = [
    { agent_id: 'commander', name: 'cogseed', description: 'saved user description', enabled: true },
    { agent_id: 'mine', name: '财务助手', source: 'custom', category: 'general', enabled: true },
    { agent_id: 'external', name: 'Codex', source: 'custom', runtime: { kind: 'cli', cli: 'codex' }, enabled: false },
  ];
  return { context, grid, agents, invoke,
    render: (view = 'home', query = '') => { vm.runInContext(`_agentsSubView=${JSON.stringify(view)};_agentsSearchQuery=${JSON.stringify(query)};`, context); context.renderAgentsGrid(agents); return grid.innerHTML; } };
}

describe('assistant architecture on resource home', () => {
  it('foregrounds personal assistants and retains the default assistant configuration without a compatibility disclosure', () => {
    const h = page(); const html = h.render();
    expect(html).toContain('财务助手');
    expect(html.indexOf('data-id="mine"')).toBeLessThan(html.indexOf('data-id="external"'));
    expect(html.indexOf('data-id="external"')).toBeLessThan(html.indexOf('data-id="commander"'));
    expect(html).toContain('data-id="commander"');
    expect(html).not.toContain('data-agents-ordinary-chat');
    expect(html).toContain('默认助手');
    expect(html).not.toContain('主智能体');
    expect(html).not.toContain('saved user description');
    expect(h.agents[0].description).toBe('saved user description');
  });

  it('includes personal assistants in home search and retains the dedicated management subview', () => {
    const h = page(); const html = h.render('home', '财务');
    expect(html).toContain('data-id="mine"'); expect(html).not.toContain('data-id="external"');
    const mine = h.render('mine'); expect(mine).toContain('data-id="mine"');
    expect(mine).not.toContain('data-id="commander"'); expect(mine).not.toContain('data-id="external"');
  });

  it('using a skill preserves the selected assistant and bound space instead of reverting to ordinary chat', async () => {
    const h = page(); await h.context.useSkill('receipt-check', '票据核对');
    expect(h.context.window.prepareTaskConversation).toHaveBeenCalledWith('mine', 'finance');
    expect(h.context.setChatRecipient).not.toHaveBeenCalledWith('new-chat', { kind: 'commander' });
    expect(h.context.setChatUseSelection).toHaveBeenCalledWith('new-chat', { kind: 'skill', id: 'receipt-check', name: '票据核对' });
  });

  it('retains ordinary chat when no assistant is selected', async () => {
    const h = page(); h.context.window.getPersonalBotShellContext = () => ({ selected: null });
    h.context.window.getPersonalBotConversationBinding = () => null;
    await h.context.useSkill('receipt-check', '票据核对');
    expect(h.context.setChatRecipient).toHaveBeenCalledWith('new-chat', { kind: 'commander' });
  });

  it.each(['account', 'assistant'])('does not adopt a late skill selection after the %s changes', async kind => {
    const h = page(); let release!: (value: unknown) => void;
    h.invoke.mockImplementation(() => new Promise(resolve => { release = resolve; }));
    const using = h.context.useSkill('receipt-check', '票据核对');
    if (kind === 'account') h.context.currentUserId = 'different';
    else h.context.window.getPersonalBotShellContext = () => ({ selected: { agent_id: 'different', enabled: true } });
    release({}); await using;
    expect(h.context.window.prepareTaskConversation).not.toHaveBeenCalled();
    expect(h.context.setView).not.toHaveBeenCalled(); expect(h.context.setChatUseSelection).not.toHaveBeenCalled();
  });

  it('does not fall back to ordinary chat when the selected assistant cannot prepare its conversation', async () => {
    const h = page(); h.context.window.prepareTaskConversation.mockReturnValue(false);
    await h.context.useSkill('receipt-check', '票据核对');
    expect(h.context.uiAlert).toHaveBeenCalled(); expect(h.context.setView).not.toHaveBeenCalled();
    expect(h.context.setChatUseSelection).not.toHaveBeenCalled();
  });
});

it('uses retained resource context after currentCid is cleared and ignores an unrelated draft space', async () => {
  const h = page(); h.context.currentCid = null;
  h.context.window.getNewChatSpaceId = () => 'unrelated-draft';
  h.context.window.getPersonalBotResourceContext = () => ({ agentId: 'mine', spaceId: 'actual-space' });
  await h.context.useSkill('receipt-check', '票据核对');
  expect(h.context.window.prepareTaskConversation).toHaveBeenCalledWith('mine', 'actual-space');
});
