import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createContext, runInContext } from 'node:vm';
import { describe, expect, it, vi } from 'vitest';

const source = (name: string) => readFileSync(resolve(__dirname, '../../src/renderer/modules', name), 'utf8');

function fixture({ view = 'conversation', selected = true, compact = false, collapsed = false } = {}) {
  const classes = new Set(['assistant-shell-enabled']);
  const classList = {
    contains: (name: string) => classes.has(name),
    add: (name: string) => classes.add(name),
    remove: (name: string) => classes.delete(name),
    toggle(name: string, force = !classes.has(name)) {
      if (force) classes.add(name); else classes.delete(name);
      return force;
    },
  };
  const handlers = new Map<string, Array<(event: any) => unknown>>();
  const attributes = new Map<string, string>();
  const buttonHandlers: Array<() => unknown> = [];
  const taskButton = {
    focus: vi.fn(),
    addEventListener: (_type: string, handler: () => unknown) => buttonHandlers.push(handler),
    setAttribute: (name: string, value: string) => attributes.set(name, value),
    removeAttribute: (name: string) => attributes.delete(name),
    // The production task button has no shell-action or assistant shortcut attributes.
    closest: () => null,
  };
  const bot = { agent_id: 'helper-a', name: 'Helper A' };
  let selection: typeof bot | null = selected ? bot : null;
  const storage = new Map([['cogseed:sidebar-collapsed', collapsed ? '1' : '0']]);
  const media = { matches: compact, addEventListener: vi.fn() };
  const context: any = {
    document: {
      readyState: 'complete', body: { classList, dataset: { shellModule: 'task' } },
      documentElement: { style: { setProperty: vi.fn() }, addEventListener: vi.fn() },
      getElementById: (id: string) => id === 'task-nav-btn' ? taskButton : null,
      querySelector: () => null, querySelectorAll: () => [],
      addEventListener: (type: string, handler: (event: any) => unknown) => {
        handlers.set(type, [...(handlers.get(type) || []), handler]);
      },
    },
    localStorage: {
      getItem: (key: string) => storage.get(key) || null,
      setItem: (key: string, value: string) => storage.set(key, value),
    },
    addEventListener: vi.fn(), matchMedia: () => media,
    getPersonalBotShellContext: () => ({ selected: selection, bots: [bot], state: 'ready' }),
    browseAllTaskConversations: vi.fn(() => { selection = null; }),
    t: (key: string) => key,
  };
  context.window = context;
  createContext(context);
  runInContext(source('state.js'), context);
  const setView = vi.fn((next: string, cid?: string | null, _options?: { preserveTaskContext: boolean }) => {
    runInContext(`currentView = ${JSON.stringify(next)}; currentCid = ${JSON.stringify(cid || null)};`, context);
    context.document.body.dataset.shellModule = ['conversation', 'new-chat', 'auto'].includes(next) ? 'task' : next;
    context.syncSidebarShellState?.();
  });
  context.setView = setView;
  setView(view, view === 'conversation' ? 'assistant-chat' : undefined);
  setView.mockClear();
  runInContext("lastConversationCid = 'ordinary-chat'; conversations = [{ conversation_id: 'ordinary-chat' }];", context);
  context.navigatePersonalBot = vi.fn(async (_id: string) => { setView('conversation', 'assistant-chat'); });
  runInContext(source('sidebar-resize.js'), context);
  runInContext(source('assistant-shell.js'), context);
  // Use the actual state.js rail registration and the real document delegates.
  const registration = source('state.js').split('\n').find(line => line.includes("getElementById('task-nav-btn')?.addEventListener"));
  if (!registration) throw new Error('Missing production task rail binding');
  runInContext(registration, context);
  const click = async () => {
    const pending = buttonHandlers.map(handler => handler());
    for (const handler of handlers.get('click') || []) handler({ target: taskButton });
    await Promise.all(pending);
  };
  return { context, classList, attributes, storage, media, setView, click,
    selection: () => selection, select: (value: typeof bot | null) => { selection = value; } };
}

describe('task rail preserves the current assistant scope', () => {
  it.each(['conversation', 'new-chat', 'auto'])('toggles once on the first and second click in %s', async view => {
    const app = fixture({ view });
    await app.click();
    expect(app.classList.contains('sidebar-collapsed')).toBe(true);
    expect(app.attributes.get('aria-expanded')).toBe('false');
    expect(app.selection()?.agent_id).toBe('helper-a');
    expect(app.context.browseAllTaskConversations).not.toHaveBeenCalled();
    expect(app.context.navigatePersonalBot).not.toHaveBeenCalled();
    expect(app.setView).not.toHaveBeenCalled();
    await app.click();
    expect(app.classList.contains('sidebar-collapsed')).toBe(false);
    expect(app.attributes.get('aria-expanded')).toBe('true');
    expect(app.selection()?.agent_id).toBe('helper-a');
  });

  it.each(['settings', 'kb', 'personal-bots'])('returns from %s through current assistant navigation', async view => {
    const app = fixture({ view, collapsed: true });
    await app.click();
    expect(app.context.navigatePersonalBot).toHaveBeenCalledExactlyOnceWith('helper-a');
    expect(app.context.browseAllTaskConversations).not.toHaveBeenCalled();
    expect(app.selection()?.agent_id).toBe('helper-a');
    expect(app.setView).toHaveBeenCalledExactlyOnceWith('conversation', 'assistant-chat');
    expect(app.classList.contains('sidebar-collapsed')).toBe(false);
  });

  it('lets assistant navigation restore an empty assistant draft without using a global last chat', async () => {
    const app = fixture({ view: 'settings' });
    app.context.navigatePersonalBot.mockImplementation(async () => {
      app.setView('new-chat', null, { preserveTaskContext: true });
    });
    await app.click();
    expect(app.context.browseAllTaskConversations).not.toHaveBeenCalled();
    expect(app.setView).toHaveBeenCalledExactlyOnceWith('new-chat', null, { preserveTaskContext: true });
    expect(app.selection()?.agent_id).toBe('helper-a');
  });

  it('does not open a stale return after the selected assistant changes during navigation', async () => {
    const app = fixture({ view: 'settings', collapsed: true });
    app.context.navigatePersonalBot.mockImplementation(async () => { app.select(null); });
    await app.click();
    expect(app.context.browseAllTaskConversations).not.toHaveBeenCalled();
    expect(app.classList.contains('sidebar-collapsed')).toBe(true);
    expect(app.setView).not.toHaveBeenCalled();
  });

  it.each([false, true])('keeps compact toggling transient with saved collapse preference %s', async collapsed => {
    const app = fixture({ compact: true, collapsed });
    expect(app.classList.contains('sidebar-collapsed')).toBe(true);
    await app.click();
    expect(app.classList.contains('sidebar-collapsed')).toBe(false);
    expect(app.selection()?.agent_id).toBe('helper-a');
    expect(app.storage.get('cogseed:sidebar-collapsed')).toBe(collapsed ? '1' : '0');
    await app.click();
    expect(app.classList.contains('sidebar-collapsed')).toBe(true);
    app.media.matches = false;
    app.context.syncSidebarShellState();
    expect(app.classList.contains('sidebar-collapsed')).toBe(collapsed);
  });

  it('keeps a scope-free active task rail as a toggle', async () => {
    const app = fixture({ selected: false });
    await app.click();
    expect(app.classList.contains('sidebar-collapsed')).toBe(true);
    expect(app.context.browseAllTaskConversations).not.toHaveBeenCalled();
  });

  it('retains ordinary conversation fallback when no assistant is selected', async () => {
    const app = fixture({ view: 'settings', selected: false });
    await app.click();
    expect(app.context.navigatePersonalBot).not.toHaveBeenCalled();
    expect(app.context.browseAllTaskConversations).toHaveBeenCalled();
    expect(app.setView).toHaveBeenCalledExactlyOnceWith('conversation', 'ordinary-chat');
    expect(app.classList.contains('sidebar-collapsed')).toBe(false);
  });
});
