import * as fs from 'node:fs';
import * as path from 'node:path';
import * as vm from 'node:vm';
import { describe, expect, it, vi } from 'vitest';

const read = (file: string) => fs.readFileSync(path.resolve(__dirname, '../../', file), 'utf8');
const flush = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };
function deferred() {
  let resolve!: (value: any) => void;
  const promise = new Promise<any>((done) => { resolve = done; });
  return { promise, resolve };
}

// Execute the production page and its real click bindings, with controlled IPC
// completion order. No test bridge or private state is added to the renderer.
function loadWorkspace() {
  let now = Date.now();
  let html = '';
  let controls: any[] = [];
  const writes: string[] = [];
  const answers = new Map<string, any>();
  const events = new Map<string, () => void>();
  let modal: any = null;
  const artifactWindow = { innerHTML: '' };
  const artifactList = { getBoundingClientRect: () => ({ top: 0 }) };
  const artifactResults = { set innerHTML(_value: string) { artifactWindow.innerHTML = ''; } };
  const toast = { textContent: '', classList: { add() {}, remove() {} }, _timer: null };
  const matches = (element: any, selector: string) => selector.split(',').some((part) => {
    const attrs = [...part.matchAll(/\[([^\]=]+)(?:="([^"]*)")?\]/g)];
    return attrs.length > 0 && attrs.every(([, key, value]) => key in element.attrs && (value === undefined || element.attrs[key] === value));
  });
  const root: any = {
    attributes: {} as Record<string, string>, scrollTop: 0, clientHeight: 600,
    getBoundingClientRect: () => ({ top: 0 }),
    setAttribute(name: string, value: any) { this.attributes[name] = String(value); },
    addEventListener() {},
    querySelectorAll: (selector: string) => controls.filter((el) => matches(el, selector)),
    querySelector: (selector: string) => controls.find((el) => matches(el, selector)) || null,
    get innerHTML() { return html; },
    set innerHTML(value: string) {
      html = value; writes.push(value); artifactWindow.innerHTML = '';
      controls = [...value.matchAll(/<(button|input|select|textarea|article)\b([^>]*)>/g)].map(([, , text]) => {
        const attrs = Object.fromEntries([...text.matchAll(/([\w-]+)="([^"]*)"/g)].map(([, k, v]) => [k, v]));
        const dataset = Object.fromEntries(Object.entries(attrs).filter(([k]) => k.startsWith('data-'))
          .map(([k, v]) => [k.slice(5).replace(/-([a-z])/g, (_, c: string) => c.toUpperCase()), v]));
        const listeners = new Map<string, (event: any) => any>();
        const control: any = {
          attrs,
          dataset,
          value: attrs.value || '',
          disabled: 'disabled' in attrs,
          hidden: 'hidden' in attrs,
          tabIndex: Number(attrs.tabindex || 0),
          scrollIntoView: vi.fn(),
          getAttribute: (name: string) => attrs[name] || null,
          matches: (selector: string) => matches(control, selector),
          addEventListener: (type: string, fn: any) => listeners.set(type, fn),
          fire: (type = 'click', event: Record<string, unknown> = {}) => listeners.get(type)?.({ preventDefault() {}, stopPropagation() {}, ...event }),
        };
        control.focus = vi.fn(() => { document.activeElement = control; });
        return control;
      });
    },
  };
  const document: any = {
    activeElement: null, addEventListener() {},
    getElementById: (id: string) => id === 'ws-view' ? root : id === 'ws-toast' ? toast : null,
    querySelector: (selector: string) => {
      if (selector === '[data-ws="art-results"]' && html.includes('data-ws="art-results"')) return artifactResults;
      if (selector === '[data-ws="art-vlist"]' && html.includes('data-ws="art-vlist"')) return artifactList;
      if (selector === '[data-ws="art-vwindow"]' && html.includes('data-ws="art-vwindow"')) return artifactWindow;
      return null;
    }, querySelectorAll: () => [],
  };
  const invoke = vi.fn(async (channel: string, payload: any) => {
    const key = `${channel}:${payload?.spaceId || ''}`;
    if (answers.has(key)) return answers.get(key);
    if (channel === 'spaces.list') return { spaces: [{ space_id: 'a', name: 'SPACE_A' }, { space_id: 'b', name: 'SPACE_B' }] };
    if (channel === 'spaces.conversations.list') return { conversations: [{ conversation_id: `task-${payload.spaceId}`, title: `TASK_${payload.spaceId}` }] };
    const fields: Record<string, string> = { 'personalOntology.templates.catalog': 'templates', 'personalOntology.scenarios.list': 'scenarios', 'skills.list': 'skills', 'agents.list': 'agents' };
    if (fields[channel]) return { [fields[channel]]: [] };
    return {};
  });
  const context: any = { document, currentUserId: 'fixture-user', uiToast: vi.fn(), uiConfirm: vi.fn(async () => true), HTMLInputElement: class {}, Element: class {}, setTimeout, clearTimeout, Date: class extends Date { static now() { return now; } }, Map, Set, Intl, URL };
  context.window = { document, cogseed: { invoke }, addEventListener: (type: string, fn: () => void) => events.set(type, fn) };
  context.window.uiToast = context.uiToast;
  context.conversations = [];
  context.renderConversationList = vi.fn();
  context.window.getPersonalBotShellContext = () => ({ selected: { agent_id: 'owner', name: 'Owner' } });
  context.window.uiFormModal = (options: any) => {
    let resolve!: (value: unknown) => void;
    const done = new Promise(r => { resolve = r; });
    const select = { value: '', addEventListener() {} };
    modal = { options, select, closed: false, busy: false, feedback: '',
      dialog: { querySelector: (selector: string) => selector === '#ws-conversation-owner' ? select : null }, then: done.then.bind(done),
      close: (value: unknown) => { modal.closed = true; resolve({ value, reason: 'fixture' }); },
      update: (next: any) => { Object.assign(options, next); },
      setBusy: (value: boolean) => { modal.busy = value; },
      setFeedback: (value: string) => { modal.feedback = value; },
    };
    return modal;
  };
  context.renderAvatarHtml = (_icon: string, _color: string, options: any = {}) => `<span>${options.letter || ''}</span>`;
  context.setView = vi.fn((view: string) => {
    if (view === 'workspace') {
      context.window.prepareWorkspaceView?.();
      void context.window.renderWorkspace();
    } else context.window.leaveWorkspace?.();
  });
  vm.createContext(context);
  for (const name of ['ui-button', 'ui-status', 'ui-form', 'ui-empty', 'ui-page-header', 'ui-segmented-control', 'workspace']) vm.runInContext(read(`src/renderer/modules/${name}.js`), context, { filename: `${name}.js` });
  return {
    context, root, invoke, writes, answers, events, html: () => html, artifactHtml: () => artifactWindow.innerHTML,
    modal: () => modal,
    submitOwner: async (id: string) => { modal.select.value = id; await modal.options.onSubmit({ currentTarget: { querySelector: () => modal.select } }); await flush(); },
    // Existing recovery tests explicitly refresh; visit models normal navigation.
    enter: () => context.window.renderWorkspace({ force: true }),
    visit: () => context.window.renderWorkspace(),
    advanceTime: (ms: number) => { now += ms; },
    open: async (id: string) => { context.window.openWorkspaceSpace(id); await flush(); },
    click: async (action: string, attribute = '', value = '') => {
      const control = controls.find((el) => el.dataset.ws === action && (!attribute || el.dataset[attribute] === value));
      expect(control, `missing real control: ${action}`).toBeTruthy();
      control.fire(); await flush();
    },
    control: (action: string, attribute = '', value = '') => controls.find((el) => el.dataset.ws === action && (!attribute || el.dataset[attribute] === value)),
    key: async (action: string, key: string, attribute = '', value = '', extra: Record<string, unknown> = {}) => {
      const control = controls.find((el) => el.dataset.ws === action && (!attribute || el.dataset[attribute] === value));
      expect(control, `missing real control: ${action}`).toBeTruthy();
      const preventDefault = vi.fn();
      control.fire('keydown', { key, keyCode: 0, isComposing: false, preventDefault, ...extra });
      await flush();
      return preventDefault;
    },
  };
}

describe('workspace navigation and asynchronous ownership', () => {
  const owners = { bots: [{ agent_id: 'owner', name: 'Owner', enabled: true }, { agent_id: 'other', name: 'Other', enabled: true }] };
  function ownerAnswers(h: ReturnType<typeof loadWorkspace>) {
    h.answers.set('personal_bot.list_bots:', owners);
    h.answers.set('spaces.scope.resolve:a', { scope: null });
    h.answers.set('personal_bot.open:a', { ok: true, created: true, conversation_id: 'created-task' });
  }

  it('inherits the current assistant and creates a bound conversation through the canonical host route', async () => {
    const h = loadWorkspace(); ownerAnswers(h); await h.visit(); await h.open('a'); await h.click('new-task');
    expect(h.invoke).toHaveBeenCalledWith('personal_bot.open', { agentId: 'owner', mode: 'new', spaceId: 'a' });
    expect(h.invoke.mock.calls.some(([channel]) => channel === 'conversations.create')).toBe(false);
    expect(h.context.setView).toHaveBeenCalledWith('conversation', 'created-task', expect.anything());
  });

  it('requires a responsible assistant from an independent space and does not create on cancel', async () => {
    const h = loadWorkspace(); ownerAnswers(h); h.context.window.getPersonalBotShellContext = () => ({ selected: null });
    await h.visit(); await h.open('a'); await h.click('new-task');
    expect(h.modal()).toBeTruthy(); expect(h.modal().options.bodyHtml).toContain('Owner');
    expect(h.invoke.mock.calls.some(([channel]) => channel === 'personal_bot.open')).toBe(false);
    h.modal().close(null); await flush();
    expect(h.invoke.mock.calls.some(([channel]) => channel === 'conversations.create')).toBe(false);
    expect(h.context.setView).not.toHaveBeenCalledWith('conversation', expect.anything(), expect.anything());
    await h.click('new-task'); await h.submitOwner('other');
    expect(h.invoke).toHaveBeenCalledWith('personal_bot.open', { agentId: 'other', mode: 'new', spaceId: 'a' });
  });

  it('requires explicit scope admission before adding only the chosen assistant', async () => {
    const h = loadWorkspace(); ownerAnswers(h);
    h.answers.set('spaces.scope.resolve:a', { scope: { agents: ['codex'], skills: ['receipts'] } });
    h.answers.set('spaces.resources.add:a', { ok: true });
    await h.visit(); await h.open('a'); await h.click('new-task');
    expect(h.modal()).toBeTruthy();
    expect(h.invoke.mock.calls.some(([channel]) => channel === 'spaces.resources.add')).toBe(false);
    await h.submitOwner('owner');
    expect(h.modal().options.submitLabel).toBe('加入并新建会话');
    expect(h.invoke.mock.calls.some(([channel]) => channel === 'spaces.resources.add')).toBe(false);
    await h.submitOwner('owner');
    expect(h.invoke).toHaveBeenCalledWith('spaces.resources.add', { spaceId: 'a', kind: 'agent', id: 'owner' });
    expect(h.invoke).toHaveBeenCalledWith('personal_bot.open', { agentId: 'owner', mode: 'new', spaceId: 'a' });
  });

  it('does not create or fall back when admission is denied or the host rejects the owner', async () => {
    const h = loadWorkspace(); ownerAnswers(h);
    h.answers.set('spaces.scope.resolve:a', { scope: { agents: ['codex'], skills: [] } });
    await h.visit(); await h.open('a'); await h.click('new-task'); await h.submitOwner('owner');
    expect(h.invoke.mock.calls.some(([channel]) => channel === 'personal_bot.open' || channel === 'spaces.resources.add')).toBe(false);
    h.answers.set('spaces.resources.add:a', { error: 'scope unavailable' });
    await h.submitOwner('owner'); expect(h.modal().feedback).toContain('scope unavailable');
    expect(h.invoke.mock.calls.some(([channel]) => channel === 'conversations.create' || channel === 'personal_bot.open')).toBe(false);
  });

  it('ignores late owner discovery after navigation or an account change', async () => {
    const h = loadWorkspace(); ownerAnswers(h); const pending = deferred();
    h.answers.set('personal_bot.list_bots:', pending.promise);
    await h.visit(); await h.open('a'); await h.click('new-task'); await h.open('b');
    h.context.currentUserId = 'other-account'; pending.resolve(owners); await flush();
    expect(h.modal()).toBeNull();
    expect(h.invoke.mock.calls.some(([channel]) => ['conversations.create', 'spaces.resources.add', 'personal_bot.open'].includes(channel))).toBe(false);
  });

  it('holds one creation and never navigates a late result into a different space', async () => {
    const h = loadWorkspace(); ownerAnswers(h); const pending = deferred();
    h.answers.set('personal_bot.open:a', pending.promise);
    await h.visit(); await h.open('a'); await h.click('new-task'); await h.click('new-task');
    expect(h.invoke.mock.calls.filter(([channel]) => channel === 'personal_bot.open')).toHaveLength(1);
    await h.open('b'); h.context.setView.mockClear(); pending.resolve({ ok: true, created: true, conversation_id: 'late' }); await flush();
    expect(h.context.setView).not.toHaveBeenCalled();
    expect(h.context.conversations).toContainEqual(expect.objectContaining({ conversation_id: 'late', personal_bot_agent_id: 'owner', space_id: 'a' }));
  });
  it('uses one-tab-entry semantics and keyboard navigation in space details', async () => {
    const h = loadWorkspace(); await h.enter(); await h.open('a');
    expect(h.html()).toMatch(/class="ws-space-tabs" role="tablist" aria-orientation="horizontal"/);
    expect(h.html()).toMatch(/id="ws-space-tab-tasks"[^>]*aria-selected="true"[^>]*tabindex="0"/);
    expect(h.html().match(/role="tab"/g)).toHaveLength(3);
    expect(h.html().match(/tabindex="-1"/g)).toHaveLength(2);

    const preventDefault = await h.key('space-tab', 'ArrowRight', 'tab', 'tasks');
    expect(preventDefault).toHaveBeenCalledOnce();
    expect(h.html()).toMatch(/id="ws-space-tab-artifacts"[^>]*aria-selected="true"[^>]*tabindex="0"/);
    expect(h.control('space-tab', 'tab', 'artifacts').focus).toHaveBeenCalled();
    expect(h.control('space-tab', 'tab', 'artifacts').scrollIntoView).toHaveBeenCalledWith({ block: 'nearest', inline: 'nearest' });

    const ignored = await h.key('space-tab', 'ArrowRight', 'tab', 'artifacts', { isComposing: true, keyCode: 229 });
    expect(ignored).not.toHaveBeenCalled();
    expect(h.html()).toMatch(/id="ws-space-tab-artifacts"[^>]*aria-selected="true"/);
  });

  it('shows roles once on cards while keeping outcomes and legacy primary-only labels', async () => {
    const h = loadWorkspace();
    h.answers.set('spaces.list:', { spaces: [
      { space_id: 'roles', name: 'Roles', template_name: 'PRIMARY', template_names: 'PRIMARY SECONDARY' },
      { space_id: 'outcome', name: 'Outcome', sustained_outcome: 'Ship a useful release', template_name: 'PRIMARY', template_names: 'PRIMARY SECONDARY' },
      { space_id: 'legacy', name: 'Legacy', template_name: 'LEGACY_PRIMARY' },
      { space_id: 'blank', name: 'Blank' },
    ] });
    await h.enter(); await flush();
    const cards = [...h.html().matchAll(/<article\b[\s\S]*?<\/article>/g)].map(([card]) => card);
    const card = (id: string) => cards.find((markup) => markup.includes(`data-space="${id}"`))!;
    expect(card('roles')).toContain('<p class="ws-space-roles">PRIMARY SECONDARY</p>');
    expect(card('roles')).not.toContain('class="ws-desc"');
    expect(card('outcome')).toContain('<p class="ws-desc">Ship a useful release</p>');
    expect(card('legacy')).toContain('<p class="ws-desc">LEGACY_PRIMARY</p>');
    expect(card('blank')).not.toContain('class="ws-desc"');
    expect(card('blank')).not.toContain('class="ws-space-roles"');
    await h.click('continue', 'space', 'roles');
    expect(h.invoke).toHaveBeenCalledWith('spaces.conversations.list', expect.objectContaining({ spaceId: 'roles' }));
  });

  it('shows spaces while template reads are still pending, without loading configuration catalogs', async () => {
    const h = loadWorkspace(); const response = deferred();
    h.answers.set('personalOntology.templates.catalog:', response.promise);
    const entry = h.visit(); await flush();
    const first = h.html();
    response.resolve({ templates: [] }); await entry; await flush();
    expect(first).toContain('SPACE_A'); expect(first).toContain('data-ws-catalog="templates"');
    expect(first).not.toContain('暂无可用空间模板');
    expect(h.invoke.mock.calls.some(([channel]) => ['skills.list', 'agents.list', 'localAgents.list'].includes(channel))).toBe(false);
  });

  it('starts known-space tasks immediately while its metadata refresh is pending', async () => {
    const h = loadWorkspace(); await h.enter(); const response = deferred();
    h.answers.set('spaces.list:', response.promise); const refresh = h.enter();
    await h.open('a'); const visible = h.html().includes('TASK_a');
    response.resolve({ spaces: [{ space_id: 'a', name: 'SPACE_A' }] }); await refresh;
    expect(visible).toBe(true);
  });

  it('reuses recent successful metadata on navigation but refreshes after five seconds', async () => {
    const h = loadWorkspace(); await h.visit(); await flush(); h.context.window.leaveWorkspace(); h.invoke.mockClear();
    await h.visit(); await flush(); expect(h.invoke).not.toHaveBeenCalled();
    h.context.window.leaveWorkspace(); h.advanceTime(5001); await h.visit(); await flush();
    expect(h.invoke.mock.calls.map(([channel]) => channel)).toEqual(['spaces.list']);
  });

  it('keeps template failures local and retries without reloading the space list', async () => {
    const h = loadWorkspace(); h.answers.set('personalOntology.templates.catalog:', { error: 'OFFLINE' });
    await h.visit(); await flush(); expect(h.html()).toContain('SPACE_A');
    expect(h.html()).toContain('data-ws="retry-catalog"');
    h.answers.delete('personalOntology.templates.catalog:'); h.invoke.mockClear();
    await h.click('retry-catalog');
    expect(h.html()).not.toContain('data-ws="retry-catalog"');
    expect(h.invoke.mock.calls.some(([channel]) => channel === 'spaces.list')).toBe(false);
  });

  it('loads configuration only when opened and prevents submission of incomplete capability data', async () => {
    const h = loadWorkspace(); await h.visit(); await flush(); const response = deferred();
    h.answers.set('skills.list:', response.promise); await h.click('create-space');
    const pending = h.html();
    response.resolve({ skills: [] }); await flush();
    expect(pending).toContain('data-ws-catalog="configuration"');
    expect(pending).toMatch(/<button[^>]*disabled[^>]*data-ws="confirm-create"/);
    expect(h.html()).toContain('data-ws="create-name"');
    expect(h.html()).not.toMatch(/<button[^>]*disabled[^>]*data-ws="confirm-create"/);
    expect(h.invoke.mock.calls.some(([channel]) => channel === 'spaces.create')).toBe(false);
  });

  it('exposes and updates the selected state of collaborating Agent tools', async () => {
    const h = loadWorkspace();
    h.answers.set('localAgents.list:', {
      entries: [
        { type: 'claude', available: true },
        { type: 'codex', available: true },
      ],
    });
    await h.visit(); await h.click('create-space'); await flush();

    expect(h.control('toggle-create-tool', 'id', 'claude').attrs['aria-pressed']).toBe('false');
    expect(h.control('toggle-create-tool', 'id', 'codex').attrs['aria-pressed']).toBe('false');

    await h.click('toggle-create-tool', 'id', 'codex');
    expect(h.control('toggle-create-tool', 'id', 'codex').attrs['aria-pressed']).toBe('true');

    await h.click('toggle-create-tool', 'id', 'claude');
    expect(h.control('toggle-create-tool', 'id', 'claude').attrs['aria-pressed']).toBe('true');
    expect(h.html()).not.toContain('selected locked');
  });

  it('does not mark visible tasks busy while only an unused artifact read is pending', async () => {
    const h = loadWorkspace(); await h.enter(); const response = deferred();
    h.answers.set('spaces.artifacts.list:a', response.promise); await h.open('a');
    expect(h.html()).toContain('TASK_a'); expect(h.root.attributes['aria-busy']).toBe('false');
    response.resolve({ artifacts: [] }); await flush();
  });

  it('joins pending catalogs across visits and refreshes them only after their own TTL', async () => {
    const h = loadWorkspace(); const response = deferred();
    h.answers.set('personalOntology.templates.catalog:', response.promise);
    await h.visit(); h.context.window.leaveWorkspace(); await h.visit();
    expect(h.invoke.mock.calls.filter(([channel]) => channel === 'personalOntology.templates.catalog')).toHaveLength(1);
    response.resolve({ templates: [] }); await flush();
    h.context.window.leaveWorkspace(); h.advanceTime(29000); h.invoke.mockClear(); await h.visit();
    expect(h.invoke.mock.calls.map(([channel]) => channel)).toEqual(['spaces.list']);
    h.context.window.leaveWorkspace(); h.advanceTime(1001); h.invoke.mockClear(); await h.visit(); await flush();
    expect(h.invoke.mock.calls.map(([channel]) => channel)).toEqual([
      'personalOntology.templates.catalog',
      'personalOntology.scenarios.list',
      'templates.catalog.list',
    ]);
  });

  it('keeps configuration errors local and retries only the failed catalog', async () => {
    const h = loadWorkspace(); await h.visit(); await h.open('a');
    h.answers.set('skills.list:', { error: 'OFFLINE' }); await h.click('space-settings');
    expect(h.html()).toContain('TASK_a'); expect(h.html()).toContain('data-ws="retry-catalog"');
    expect(h.html()).not.toContain('data-ws="save-instructions"');
    h.answers.delete('skills.list:'); h.invoke.mockClear(); await h.click('retry-catalog');
    expect(h.invoke.mock.calls.map(([channel]) => channel)).toEqual(['skills.list']);
    expect(h.html()).toContain('data-ws="save-instructions"');
    expect(h.html()).not.toContain('data-ws="retry-catalog"');
  });

  it('filters Space Skills by catalog category in the capability dialog', async () => {
    const h = loadWorkspace();
    h.answers.set('skills.list:', {
      skills: [
        { id: 'meeting-actions', name: 'Meeting actions', description_zh: '整理会议纪要和待办', category: 'office' },
        { id: 'video-studio', name: 'Video studio', description_zh: '生成短视频', category: 'creation' },
        { id: 'source-extraction', name: 'Source extraction', description_zh: '提取资料要点', category: 'data' },
      ],
    });
    await h.enter(); await h.open('a'); await h.click('space-settings'); await flush();
    await h.click('edit-ability', 'kind', 'skill');
    expect(h.html()).toContain('data-ws="edit-skill-search"');
    expect(h.html()).toContain('data-category="office"');
    expect(h.html()).toContain('meeting-actions');
    expect(h.html()).toContain('video-studio');
    // 分类筛选走共享 uiChip：选中态是 is-selected + aria-pressed，计数走尾部槽。
    expect(h.html()).toMatch(/class="ui-chip is-selected"[^>]*aria-pressed="true"[^>]*data-category=""/);
    expect(h.html()).toMatch(/data-category="office"[\s\S]{0,200}<span class="ui-chip__count">\d+<\/span>/);

    const search = h.control('edit-skill-search');
    search.value = '视频';
    search.fire('input');
    await new Promise((resolve) => setTimeout(resolve, 140)); await flush();
    expect(h.html()).toContain('video-studio');
    expect(h.html()).not.toContain('meeting-actions');

    search.value = '';
    search.fire('input');
    await new Promise((resolve) => setTimeout(resolve, 140)); await flush();
    await h.click('edit-skill-category', 'category', 'office');
    expect(h.html()).toMatch(/class="ui-chip is-selected"[^>]*aria-pressed="true"[^>]*data-category="office"/);
    expect(h.html()).toContain('meeting-actions');
    expect(h.html()).not.toContain('video-studio');
    expect(h.html()).not.toContain('source-extraction');
  });

  it('does not reopen a canceled create dialog or repaint a hidden page when capabilities arrive late', async () => {
    const h = loadWorkspace(); await h.visit(); const skills = deferred(); const agents = deferred();
    h.answers.set('skills.list:', skills.promise); h.answers.set('agents.list:', agents.promise);
    await h.click('create-space'); await h.click('close-create');
    skills.resolve({ skills: [] }); await flush();
    expect(h.html()).not.toContain('data-ws="confirm-create"');
    h.context.window.leaveWorkspace(); h.writes.length = 0;
    agents.resolve({ agents: [] }); await flush(); expect(h.writes).toHaveLength(0);
    await h.visit(); expect(h.html()).not.toContain('data-ws="confirm-create"');
  });

  it('invalidates recent metadata after task creation and rejects a pre-mutation read', async () => {
    const h = loadWorkspace(); await h.visit(); await h.open('a'); const old = deferred();
    h.answers.set('spaces.list:', old.promise); const refresh = h.enter();
    h.answers.set('conversations.create:a', { conversation: { conversation_id: 'created-task', space_id: 'a' } });
    ownerAnswers(h);
    await h.click('new-task');
    h.answers.set('spaces.list:', { spaces: [{ space_id: 'a', name: 'AFTER_CREATION' }] });
    h.invoke.mockClear(); await h.visit();
    expect(h.invoke.mock.calls.filter(([channel]) => channel === 'spaces.list')).toHaveLength(1);
    old.resolve({ spaces: [{ space_id: 'a', name: 'BEFORE_CREATION' }] }); await refresh; await flush();
    expect(h.html()).toContain('AFTER_CREATION'); expect(h.html()).not.toContain('BEFORE_CREATION');
  });

  it('keeps a post-save metadata read single-flight when an older navigation read finishes', async () => {
    const h = loadWorkspace(); await h.visit(); await h.open('a'); await h.click('space-settings');
    const old = deferred(); const fresh = deferred();
    h.answers.set('spaces.list:', old.promise); const refresh = h.enter();
    h.answers.set('spaces.list:', fresh.promise); await h.click('save-instructions');
    expect(h.invoke.mock.calls.some(([channel]) => channel === 'spaces.instructions.set')).toBe(true);
    old.resolve({ spaces: [{ space_id: 'a', name: 'BEFORE_SAVE' }] }); await refresh; await flush();
    h.context.window.leaveWorkspace(); h.invoke.mockClear(); const revisit = h.visit(); await flush();
    expect(h.invoke.mock.calls.some(([channel]) => channel === 'spaces.list')).toBe(false);
    fresh.resolve({ spaces: [{ space_id: 'a', name: 'AFTER_SAVE' }] }); await revisit; await flush();
    expect(h.html()).toContain('AFTER_SAVE'); expect(h.html()).not.toContain('BEFORE_SAVE');
  });

  it('rejects older Hub template and Agent catalogs after a language refresh supersedes them', async () => {
    const h = loadWorkspace(); const templates = deferred(); const agents = deferred();
    h.answers.set('templates.catalog.list:', templates.promise);
    h.answers.set('agents.list:', agents.promise); await h.visit(); await h.click('create-space');
    h.answers.set('templates.catalog.list:', {
      ok: true,
      items: [{ template_id: 'new', name: 'NEW_TEMPLATE', description: '', creatable: true }],
    });
    h.answers.set('agents.list:', { agents: [{ agent_id: 'new-agent', name: 'NEW_AGENT' }] });
    h.events.get('i18n-change')?.(); await flush();
    templates.resolve({
      ok: true,
      items: [{ template_id: 'old', name: 'OLD_TEMPLATE', description: '', creatable: true }],
    });
    agents.resolve({ agents: [{ agent_id: 'old-agent', name: 'OLD_AGENT' }] }); await flush();
    expect(h.html()).toContain('NEW_TEMPLATE'); expect(h.html()).not.toContain('OLD_TEMPLATE');
    await h.click('open-ability', 'kind', 'task');
    expect(h.html()).toContain('NEW_AGENT'); expect(h.html()).not.toContain('OLD_AGENT');
  });

  it('updates visible artifact author labels when deferred Agents arrive without leaking the previous space', async () => {
    const h = loadWorkspace(); await h.visit(); const agents = deferred();
    h.answers.set('agents.list:', agents.promise);
    h.answers.set('spaces.artifacts.list:a', { artifacts: [{ name: 'A.txt', agentIds: ['alpha'] }] });
    h.answers.set('spaces.artifacts.list:b', { artifacts: [{ name: 'B.txt', agentIds: ['beta'] }] });
    await h.open('a'); await h.click('space-tab', 'tab', 'artifacts');
    expect(h.artifactHtml()).toContain('alpha');
    await h.open('b'); await h.click('space-tab', 'tab', 'artifacts');
    expect(h.artifactHtml()).toContain('beta');
    agents.resolve({ agents: [{ agent_id: 'alpha', name: 'AUTHOR_A' }, { agent_id: 'beta', name: 'AUTHOR_B' }] }); await flush();
    expect(h.artifactHtml()).toContain('AUTHOR_B'); expect(h.artifactHtml()).not.toContain('AUTHOR_A');
    expect(h.invoke.mock.calls.filter(([channel]) => channel === 'agents.list')).toHaveLength(1);
    expect(h.invoke.mock.calls.some(([channel]) => channel === 'skills.list')).toBe(false);
  });

  it('keeps a warmed center visible on revisit and joins an in-flight refresh', async () => {
    const h = loadWorkspace(); await h.enter(); await flush();
    const response = deferred(); h.answers.set('spaces.list:', response.promise);
    h.writes.length = 0; h.invoke.mockClear();
    const first = h.enter(); const second = h.enter();
    expect(h.html()).toContain('ws-center-header');
    expect(h.writes.every((html) => !html.includes('class="ws-loading"'))).toBe(true);
    expect(h.invoke.mock.calls.filter(([channel]) => channel === 'spaces.list')).toHaveLength(1);
    response.resolve({ spaces: [{ space_id: 'a', name: 'SPACE_A' }] }); await Promise.all([first, second]);
    expect(h.root.attributes['aria-busy']).toBe('false');
  });

  it('never pre-renders or navigates during data-only warmup, even when the user enters mid-flight', async () => {
    const h = loadWorkspace(); const response = deferred(); h.answers.set('spaces.list:', response.promise);
    const warm = h.context.window.warmWorkspace();
    expect(h.writes).toHaveLength(0);
    h.context.window.openWorkspaceSpace('b');
    response.resolve({ spaces: [{ space_id: 'a', name: 'SPACE_A' }, { space_id: 'b', name: 'SPACE_B' }] });
    await warm; await flush();
    expect(h.html()).toContain('<h1>SPACE_B</h1>');
    expect(h.html()).toContain('TASK_b');
    expect(h.invoke.mock.calls.filter(([channel]) => channel === 'spaces.list')).toHaveLength(1);
  });

  it('clears A data before the first B frame and shows loading instead of a false empty state', async () => {
    const h = loadWorkspace(); await h.enter(); await h.open('a');
    expect(h.html()).toContain('TASK_a');
    const response = deferred(); h.answers.set('spaces.conversations.list:b', response.promise);
    h.writes.length = 0; await h.open('b');
    expect(h.html()).toContain('<h1>SPACE_B</h1>');
    expect(h.html()).toContain('data-ws-detail-loading');
    expect(h.writes.filter((html) => html.includes('<h1>SPACE_B</h1>')).every((html) => !html.includes('TASK_a'))).toBe(true);
    response.resolve({ conversations: [{ conversation_id: 'b-2', title: 'TASK_b_NEW' }] }); await flush();
    expect(h.html()).toContain('TASK_b_NEW');
    expect(h.html()).not.toContain('data-ws-detail-loading');
  });

  it('drops late tasks from A after B has loaded', async () => {
    const h = loadWorkspace(); await h.enter();
    const response = deferred(); h.answers.set('spaces.conversations.list:a', response.promise);
    await h.open('a'); await h.open('b');
    expect(h.html()).toContain('TASK_b');
    response.resolve({ conversations: [{ conversation_id: 'a-late', title: 'LATE_A' }] }); await flush();
    expect(h.html()).toContain('<h1>SPACE_B</h1>');
    expect(h.html()).toContain('TASK_b');
    expect(h.html()).not.toContain('LATE_A');
  });

  it('rejects an old A artifact response after A -> B -> A (not only different IDs)', async () => {
    const h = loadWorkspace(); await h.enter(); const response = deferred();
    h.answers.set('spaces.artifacts.list:a', response.promise); await h.open('a');
    await h.open('b'); h.answers.set('spaces.artifacts.list:a', { artifacts: [] }); await h.open('a');
    await h.click('space-tab', 'tab', 'artifacts');
    response.resolve({ artifacts: [{ name: 'STALE_A.html', path: '/fixture/STALE_A.html', ext: '.html', time: 1 }] }); await flush();
    expect(h.html()).not.toContain('STALE_A');
    expect(h.invoke.mock.calls.some(([channel, payload]) => channel === 'workspace.statPath' && payload.path === '/fixture/STALE_A.html')).toBe(false);
    expect(h.html()).toMatch(/data-tab="artifacts"[^>]*>\s*产物<span>0<\/span>/);
    expect(h.html()).toContain('<h1>SPACE_A</h1>');
  });

  it('shows an actionable missing-space state without falling back or reading another space', async () => {
    const h = loadWorkspace(); await h.enter(); h.invoke.mockClear(); await h.open('deleted');
    expect(h.html()).toContain('data-ws-space-unavailable');
    expect(h.html()).toContain('ui-empty-state--actionable');
    expect(h.html()).toContain('ws-recovery-page');
    expect(h.html()).not.toContain('<h1>SPACE_A</h1>');
    expect(h.invoke.mock.calls.some(([channel]) => channel === 'spaces.conversations.list')).toBe(false);
    await h.click('back-to-center'); expect(h.html()).toContain('ws-center-header');
  });

  it('retains the last safe center on refresh failure and offers a working local retry', async () => {
    const h = loadWorkspace(); await h.enter(); h.answers.set('spaces.list:', { error: 'OFFLINE' }); await h.enter();
    expect(h.html()).toContain('SPACE_A'); expect(h.html()).toContain('data-ws="retry-load"');
    h.answers.delete('spaces.list:'); await h.click('retry-load'); await flush();
    expect(h.html()).toContain('SPACE_A'); expect(h.html()).not.toContain('data-ws="retry-load"');
  });

  it('keeps failed detail reads retryable instead of caching them as an empty successful result', async () => {
    const h = loadWorkspace(); await h.enter(); h.answers.set('spaces.conversations.list:a', { error: 'OFFLINE' }); await h.open('a');
    expect(h.html()).toContain('data-ws="retry-detail"');
    expect(h.html()).toContain('ui-empty-state--actionable');
    h.answers.delete('spaces.conversations.list:a'); await h.click('retry-detail');
    expect(h.html()).toContain('TASK_a'); expect(h.html()).not.toContain('data-ws="retry-detail"');
  });

  it('does not repaint hidden workspace DOM after navigating away during a request', async () => {
    const h = loadWorkspace(); await h.enter(); const response = deferred(); h.answers.set('spaces.conversations.list:a', response.promise);
    await h.open('a'); h.context.setView('new-chat'); h.writes.length = 0;
    response.resolve({ conversations: [{ conversation_id: 'late', title: 'LATE' }] }); await flush();
    expect(h.writes).toHaveLength(0);
    const enter = h.enter(); expect(h.html()).toContain('ws-center-header'); await enter;
    expect(h.html()).not.toContain('<h1>SPACE_A</h1>');
  });

  it('does not reset the current detail when the active sidebar entry is clicked again', async () => {
    const h = loadWorkspace(); await h.enter(); await h.open('b');
    await h.enter(); expect(h.html()).toContain('<h1>SPACE_B</h1>'); expect(h.html()).toContain('TASK_b');
  });

  it('rejects old A task and asset results after A -> B -> A', async () => {
    const h = loadWorkspace(); await h.enter(); const tasks = deferred(); const assets = deferred();
    h.answers.set('spaces.conversations.list:a', tasks.promise);
    h.answers.set('recall.assets.listForSpace:a', assets.promise);
    await h.open('a'); await h.open('b');
    h.answers.delete('spaces.conversations.list:a'); h.answers.set('recall.assets.listForSpace:a', { assets: [] });
    await h.open('a');
    tasks.resolve({ conversations: [{ conversation_id: 'old-a', title: 'OLD_A_TASK' }] });
    assets.resolve({ assets: [{ id: 'old-asset', title: 'OLD_A_ASSET', status: 'active' }] }); await flush();
    expect(h.html()).toContain('TASK_a'); expect(h.html()).not.toContain('OLD_A_TASK');
    expect(h.html()).toMatch(/data-tab="assets"[^>]*>\s*资产<span>0<\/span>/);
  });

  it('clears in-flight detail ownership when a refreshed catalog reports the space deleted', async () => {
    const h = loadWorkspace(); await h.enter(); const response = deferred();
    h.answers.set('spaces.conversations.list:a', response.promise); await h.open('a');
    h.answers.set('spaces.list:', { spaces: [{ space_id: 'b', name: 'SPACE_B' }] }); await h.enter();
    expect(h.html()).toContain('data-ws-space-unavailable');
    expect(h.root.attributes['aria-busy']).toBe('false');
    response.resolve({ conversations: [{ conversation_id: 'gone', title: 'DELETED_SPACE_TASK' }] }); await flush();
    expect(h.html()).not.toContain('DELETED_SPACE_TASK'); expect(h.html()).not.toContain('<h1>SPACE_B</h1>');
  });

  it('does not let an older catalog response overwrite a newer language refresh', async () => {
    const h = loadWorkspace(); await h.enter(); const response = deferred();
    h.answers.set('spaces.list:', response.promise); const old = h.enter();
    h.answers.set('spaces.list:', { spaces: [{ space_id: 'b', name: 'NEW_SPACE_B' }] });
    h.events.get('i18n-change')?.(); await flush();
    response.resolve({ spaces: [{ space_id: 'a', name: 'OLD_SPACE_A' }] }); await old; await flush();
    expect(h.html()).toContain('NEW_SPACE_B'); expect(h.html()).not.toContain('OLD_SPACE_A');
  });

  it('invalidates a cached card opened during a catalog refresh without returning to its old navigation', async () => {
    const h = loadWorkspace(); await h.enter(); const response = deferred();
    h.answers.set('spaces.list:', response.promise); const refresh = h.enter();
    await h.click('open-space', 'space', 'a'); expect(h.html()).toContain('TASK_a');
    response.resolve({ spaces: [{ space_id: 'b', name: 'SPACE_B' }] }); await refresh; await flush();
    expect(h.html()).toContain('data-ws-space-unavailable');
    expect(h.html()).not.toContain('TASK_a'); expect(h.html()).not.toContain('<h1>SPACE_B</h1>');
    expect(h.root.attributes['aria-busy']).toBe('false');
  });

  it('retains existing DOM when identical data returns, even after browser markup normalization', async () => {
    const h = loadWorkspace(); await h.enter(); await flush();
    // Browser innerHTML serialization is not identical to the renderer's
    // source string (e.g. attribute quoting and entity normalization).
    h.root.innerHTML = h.root.innerHTML.replace('data-ws="center-search"', "data-ws='center-search'");
    h.writes.length = 0; h.events.get('i18n-change')?.(); await flush();
    expect(h.writes).toHaveLength(0); expect(h.html()).toContain('SPACE_A');
  });

  it('keeps same-space safe content visible on a failed detail refresh', async () => {
    const h = loadWorkspace(); await h.enter(); await h.open('a');
    h.answers.set('spaces.conversations.list:a', { error: 'OFFLINE' });
    await h.click('space-tab', 'tab', 'assets');
    await h.click('space-tab', 'tab', 'tasks');
    expect(h.html()).toContain('TASK_a'); expect(h.html()).toContain('data-ws="retry-detail"');
  });

  it('does not navigate when task creation completes after the user leaves its space', async () => {
    const h = loadWorkspace(); await h.enter(); await h.open('a'); const response = deferred();
    ownerAnswers(h); h.answers.set('personal_bot.open:a', response.promise); await h.click('new-task');
    h.context.setView('new-chat'); h.context.setView.mockClear();
    response.resolve({ conversation: { conversation_id: 'created-task', space_id: 'a' } }); await flush();
    expect(h.context.setView).not.toHaveBeenCalled();
  });

  it('opens the exact new conversation without waiting for detail refresh IPC', async () => {
    const h = loadWorkspace(); await h.enter(); await h.open('a');
    ownerAnswers(h);
    h.answers.set('spaces.conversations.list:a', new Promise(() => {}));
    await h.click('new-task');
    expect(h.context.setView).toHaveBeenLastCalledWith('conversation', 'created-task', { skipLoad: true });
  });

  it('does not open a pending create dialog on another page after a slow entry load', async () => {
    const h = loadWorkspace(); const response = deferred(); h.answers.set('spaces.list:', response.promise);
    const create = h.context.window.openWorkspaceCreate(); h.context.setView('new-chat'); h.writes.length = 0;
    response.resolve({ spaces: [] }); await create; await flush();
    expect(h.writes).toHaveLength(0);
  });

  it('shows a real retry state on first-load failure and recovers without a fallback space', async () => {
    const h = loadWorkspace(); h.answers.set('spaces.list:', { error: 'OFFLINE' }); await h.enter();
    expect(h.html()).toContain('ui-empty-state--actionable'); expect(h.html()).toContain('data-ws="retry-load"');
    h.answers.delete('spaces.list:'); await h.click('retry-load'); await flush();
    expect(h.html()).toContain('ws-center-header'); expect(h.html()).not.toContain('data-ws="retry-load"');
  });

  it('ignores a late lazy-module create poll after the user navigated elsewhere', async () => {
    const h = loadWorkspace(); h.context.currentView = 'new-chat';
    await h.context.window.openWorkspaceCreate();
    expect(h.writes).toHaveLength(0); expect(h.invoke).not.toHaveBeenCalled();
  });

  it('prepares the workspace destination before boot exposes the panel and normalizes the spaces alias', () => {
    const boot = read('src/renderer/modules/boot.js');
    const route = boot.slice(boot.indexOf('function setView('));
    expect(route).toContain("if (view === 'spaces') view = 'workspace';");
    expect(route.indexOf('window.prepareWorkspaceView()')).toBeLessThan(route.indexOf("classList.add('active')"));
    expect(route).toContain('window.leaveWorkspace()');
    expect(route).toContain('window.__cogseedPendingOpenSpace = null;');
    const warmupStart = boot.indexOf('const _warmWorkspaceFeature');
    const warmup = boot.slice(warmupStart, boot.indexOf('// First-run walkthrough', warmupStart));
    expect(warmup).toContain('window.warmWorkspace()');
    expect(warmup).not.toContain('window.renderWorkspace()');
  });

  it('keeps recovery actions inside the page and preserves the production shared button styles', () => {
    const css = read('src/renderer/workspace.css');
    expect(css).toMatch(/\.ws-recovery-page\s*{[^}]*width:\s*100%;[^}]*min-width:\s*0;[^}]*box-sizing:\s*border-box;/);
    expect(css).toContain('.ws-view button:not(.ui-button):not(.ui-icon-button)');
    expect(css).not.toMatch(/\.ws-view button\s*{/);
    expect(css).toMatch(/@media \(max-width: 560px\)\s*{\s*\.ws-dialog-foot\s*{[^}]*flex-direction: column;/);
    // Workspace has no contextual sidebar (specs/008): the main content takes the full width.
    // 断言「workspace 不在侧栏模块集合里」，而不是钉死整份集合——集合会随新模块增长
    // （run-center 已加入），只有 workspace 的部分才是这条用例的契约。
    const shellSource = read('src/renderer/modules/app-shell.js');
    expect(shellSource).toMatch(/SIDEBAR_MODULES = new Set\(\[[^\]]*\]\)/);
    expect(shellSource).not.toMatch(/SIDEBAR_MODULES = new Set\(\[[^\]]*'workspace'/);
  });
});
