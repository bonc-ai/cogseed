import * as fs from 'node:fs';
import * as path from 'node:path';
import * as vm from 'node:vm';

const renderer = path.resolve(__dirname, '../../../src/renderer');
export function deferred<T = any>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

/** Bounded DOM/provider fixture: no Electron, browser, network or business files.
 * Mount production HTML, execute whole classic scripts and real shared factories.
 * Only DOM operations needed by this page are modeled; this is not visual QA. */
export function skillEvolutionPage(locale = 'en') {
  const observers = new Set<any>();
  const decode = (s: string) => s.replace(/&quot;/g, '"').replace(/&#39;/g, "'")
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
  const escapeHtml = (s: unknown) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;')
    .replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  function mutation(target: Element, attributeName: string, oldValue: string | null) {
    for (const observer of observers) {
      if (!observer.targets.has(target) || !observer.filter.includes(attributeName)) continue;
      observer.records.push({ target, attributeName, oldValue, type: 'attributes' });
      if (!observer.queued) {
        observer.queued = true;
        queueMicrotask(() => { observer.queued = false; const rows = observer.takeRecords(); if (rows.length) observer.callback(rows); });
      }
    }
  }
  class Element {
    parentElement: Element | null = null;
    children: Element[] = [];
    attrs: Record<string, string> = {};
    dataset: Record<string, string> = {};
    listeners: Record<string, Function[]> = {};
    disabled = false;
    scrollTop = 0;
    offsetHeight = 0;
    raw = '';
    text = '';
    style: any;
    constructor(public tagName: string) {
      this.style = new Proxy({}, {
        get: (_, key: string) => this.styleValues()[key] || '',
        set: (_, key: string, value) => { const s = this.styleValues(); s[key] = String(value); this.setAttribute('style', Object.entries(s).map(([k, v]) => `${k}:${v}`).join(';')); return true; },
      });
    }
    styleValues(): Record<string, string> { return Object.fromEntries((this.attrs.style || '').split(';').filter(s => s.includes(':')).map(s => s.split(':').map(x => x.trim()))); }
    get className() { return this.attrs.class || ''; }
    set className(v: string) { this.setAttribute('class', v); }
    get classList() { return { contains: (v: string) => this.className.split(/\s+/).includes(v), add: (v: string) => this.classList.toggle(v, true), remove: (v: string) => this.classList.toggle(v, false), toggle: (v: string, on?: boolean) => { const s = new Set(this.className.split(/\s+/).filter(Boolean)); const add = on ?? !s.has(v); if (add) s.add(v); else s.delete(v); this.className = [...s].join(' '); return add; } }; }
    get id() { return this.attrs.id || ''; }
    set id(v: string) { this.setAttribute('id', v); }
    get hidden() { return this.attrs.hidden !== undefined; }
    set hidden(v: boolean) { if (v) this.setAttribute('hidden', ''); else this.removeAttribute('hidden'); }
    get parentNode() { return this.parentElement; }
    get isConnected(): boolean { return this === document.body || Boolean(this.parentElement?.isConnected); }
    get childElementCount() { return this.children.length; }
    get innerHTML() { return this.raw; }
    set innerHTML(v: string) { this.raw = v; this.text = ''; for (const c of this.children) c.parentElement = null; this.children = []; parse(v, this); }
    get textContent(): string { return this.text + (this.children.length ? this.children.map(c => c.textContent).join('') : decode(this.raw.replace(/<[^>]*>/g, ''))); }
    set textContent(v: string) { this.innerHTML = ''; this.text = String(v); }
    setAttribute(k: string, v: string) { const old = this.getAttribute(k); this.attrs[k] = String(v); if (k.startsWith('data-')) this.dataset[k.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase())] = String(v); if (old !== String(v)) mutation(this, k, old); }
    getAttribute(k: string) { return this.attrs[k] ?? null; }
    removeAttribute(k: string) { const old = this.getAttribute(k); delete this.attrs[k]; if (old !== null) mutation(this, k, old); }
    appendChild(c: Element) { c.parentElement = this; this.children.push(c); return c; }
    contains(c: Element): boolean { return c === this || this.children.some(x => x.contains(c)); }
    remove() { if (this.parentElement) this.parentElement.children = this.parentElement.children.filter(c => c !== this); this.parentElement = null; }
    cloneNode(deep: boolean) { const c = new Element(this.tagName); c.attrs = { ...this.attrs }; if (deep) c.innerHTML = this.raw; return c; }
    replaceChild(next: Element, old: Element) { const i = this.children.indexOf(old); this.children[i] = next; next.parentElement = this; old.parentElement = null; }
    matches(selector: string): boolean {
      if (selector.startsWith('#')) return this.id === selector.slice(1);
      if (selector.startsWith('.')) return selector.slice(1).split('.').every(c => this.classList.contains(c));
      const a = selector.match(/^\[([^=\]]+)(?:="([^"]*)")?\]$/);
      return a ? this.getAttribute(a[1]) !== null && (a[2] === undefined || this.getAttribute(a[1]) === a[2]) : this.tagName === selector;
    }
    querySelectorAll(selector: string): Element[] { return this.children.flatMap(c => [...(c.matches(selector) ? [c] : []), ...c.querySelectorAll(selector)]); }
    querySelector(selector: string) { return this.querySelectorAll(selector)[0] || null; }
    addEventListener(type: string, fn: Function) { (this.listeners[type] ||= []).push(fn); }
    async click() { if (!this.disabled) await Promise.all((this.listeners.click || []).map(fn => fn({ target: this }))); }
  }
  function parse(html: string, root: Element) {
    const stack = [root];
    const starts = new Map<Element, number>();
    const clean = html.replace(/<!--[\s\S]*?-->/g, '').replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1>/g, '');
    for (const match of clean.matchAll(/<\/?([a-z][\w-]*)\b([^>]*?)>/gi)) {
      const tag = match[1].toLowerCase();
      if (match[0].startsWith('</')) { const i = stack.map(e => e.tagName).lastIndexOf(tag); if (i > 0) { stack[i].raw = clean.slice(starts.get(stack[i]), match.index); stack.length = i; } continue; }
      const e = new Element(tag);
      for (const a of match[2].matchAll(/([\w-]+)(?:="([^"]*)"|='([^']*)'|=([^\s>]+))?/g)) e.setAttribute(a[1], decode(a[2] ?? a[3] ?? a[4] ?? ''));
      e.disabled = e.getAttribute('disabled') !== null;
      stack[stack.length - 1].appendChild(e);
      starts.set(e, match.index! + match[0].length);
      if (!['input', 'img', 'link', 'meta', 'br', 'hr'].includes(tag)) stack.push(e);
    }
  }
  const document: any = {
    createElement: (tag: string) => new Element(tag),
    getElementById: (id: string) => document.body.querySelector(`#${id}`),
    querySelectorAll: (s: string) => document.body.querySelectorAll(s),
    querySelector: (s: string) => document.body.querySelector(s),
  };
  document.body = new Element('body');
  document.body.innerHTML = fs.readFileSync(path.join(renderer, 'index.html'), 'utf8');
  document.getElementById('panel-connections').classList.add('active');
  document.getElementById('connections-pane-skills').hidden = false;
  class MutationObserver {
    targets = new Set<Element>(); filter: string[] = []; records: any[] = []; queued = false;
    constructor(public callback: Function) { observers.add(this); }
    observe(target: Element, opts: any) { this.targets.add(target); this.filter = opts.attributeFilter; }
    takeRecords() { return this.records.splice(0); }
    disconnect() { this.targets.clear(); this.records = []; }
  }
  const events: Record<string, Function[]> = {};
  const calls: { channel: string; args: any; pending: ReturnType<typeof deferred> }[] = [];
  const t = (key: string, vars: any = {}) => {
    const table = JSON.parse(fs.readFileSync(path.join(renderer, 'locales', `${locale}.json`), 'utf8'));
    return Object.entries(vars).reduce((s: string, [k, v]) => s.replaceAll(`{${k}}`, String(v)), table[key] || key);
  };
  const context: any = vm.createContext({
    document, MutationObserver, escapeHtml, t,
    createLogger: () => ({ warn() {}, error() {}, info() {} }),
    requestAnimationFrame: (fn: Function) => fn(), setTimeout: () => 0,
    pickDesc: () => '', getLang: () => locale, refreshChatUseChips() {},
    _renderSourceMetaHtml: () => '', _mountDetailCategorySelect: async () => {},
    apiFetch: async () => ({ json: async () => ({ ok: true, content: '', ext: 'txt' }) }),
    getComputedStyle: (e: Element) => ({ display: e.hidden || e.classList.contains('is-hidden') || (e.classList.contains('panel') && !e.classList.contains('skills-embedded-panel') && !e.classList.contains('active')) ? 'none' : e.style.display || 'block', visibility: e.style.visibility || 'visible' }),
  });
  context.window = context;
  context.addEventListener = (name: string, fn: Function) => (events[name] ||= []).push(fn);
  context.cogseed = { invoke: (channel: string, args: any) => { const pending = deferred(); calls.push({ channel, args, pending }); return pending.promise; } };
  for (const f of ['icons.js', 'ui-button.js', 'ui-empty.js', 'ui-status.js', 'dialogs.js', 'skills.js', 'connections.js']) {
    vm.runInContext(fs.readFileSync(path.join(renderer, 'modules', f), 'utf8'), context, { filename: f });
  }
  // Read-only list provider; production navigation/selectSkillFile remain intact.
  context.loadSkills = async () => [];
  const run = (code: string) => vm.runInContext(code, context);
  const panel = document.getElementById('skills-evolution-panel');
  return {
    context, document, calls, panel, t, run,
    // A task boundary drains cross-context Promise assimilation and observer delivery.
    flush: () => new Promise<void>(resolve => setImmediate(resolve)),
    open: (id: string, source = 'custom') => context._showSkillsDetailView(source, id, { expandSource: false }),
    leave: () => context._showSkillsGridView(),
    // Exercise the real Connections tab callback; recovery is never a provider stub.
    tab: (name: string) => context.activateConnectionsTab(name),
    list: (i = calls.filter(c => c.channel === 'skills.evolution.list').length - 1) => calls.filter(c => c.channel === 'skills.evolution.list')[i],
    action: () => calls.filter(c => c.channel !== 'skills.evolution.list').at(-1),
    button: (act = 'confirm') => panel.querySelector(`[data-evolution-act="${act}"]`),
    retry: () => panel.querySelector('[data-evolution-retry]'),
    language: async (lang: string) => { locale = lang; for (const fn of events['i18n-change'] || []) fn({}); await Promise.resolve(); },
    event: (name: string, detail: any) => { for (const fn of events[name] || []) fn({ detail }); },
  };
}

export const proposal = (id: string, status = 'staged') => ({ id, status, rationale: id, patch: { file: `${id}.md` }, gates: [{ gate: 'fixture', ok: false }] });
