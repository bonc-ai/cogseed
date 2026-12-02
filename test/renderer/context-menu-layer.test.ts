import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import vm from 'node:vm';
import { describe, expect, it } from 'vitest';

const root = resolve(__dirname, '../..');
const source = readFileSync(resolve(root, 'src/renderer/modules/context-menu.js'), 'utf8');

function matchesSimple(el: FakeElement, selector: string): boolean {
  const attr = selector.match(/^\[([a-z-]+)="([^"]*)"\]$/i);
  if (attr) return el.attrs[attr[1]] === attr[2];
  const id = selector.match(/#([^.#]+)/)?.[1];
  const classes = Array.from(selector.matchAll(/\.([^.#]+)/g), (m) => m[1]);
  const tag = selector.replace(/[#.][^.#]+/g, '').trim();
  if (tag && el.tagName.toLowerCase() !== tag.toLowerCase()) return false;
  if (id && el.id !== id) return false;
  const own = el.className.split(/\s+/);
  return classes.every((name) => own.includes(name));
}

function matchesSelector(el: FakeElement, selector: string): boolean {
  return selector.split(',').some((part) => matchesSimple(el, part.trim()));
}

class FakeClassList {
  constructor(private readonly el: FakeElement) {}
  private names() { return this.el.className.split(/\s+/).filter(Boolean); }
  add(...names: string[]) { this.el.className = Array.from(new Set([...this.names(), ...names])).join(' '); }
  remove(...names: string[]) { this.el.className = this.names().filter((n) => !names.includes(n)).join(' '); }
  contains(name: string) { return this.names().includes(name); }
}

class FakeElement {
  id = '';
  attrs: Record<string, string> = {};
  dataset: Record<string, string> = {};
  classList = new FakeClassList(this);
  className = '';
  textContent = '';
  style: Record<string, string> = {};
  parentElement: FakeElement | null = null;
  readonly tagName: string;
  readonly children: FakeElement[] = [];

  constructor(tagName = 'div', id = '') {
    this.tagName = tagName.toUpperCase();
    if (id) this.id = id;
  }

  appendChild(child: FakeElement) {
    this.children.push(child);
    child.parentElement = this;
    return child;
  }

  remove() {
    if (!this.parentElement) return;
    const index = this.parentElement.children.indexOf(this);
    if (index >= 0) this.parentElement.children.splice(index, 1);
    this.parentElement = null;
  }

  get isConnected() { return this.tagName === 'BODY' || !!this.parentElement?.isConnected; }

  contains(node: FakeElement | null): boolean {
    if (!node) return false;
    if (node === this) return true;
    return this.children.some((child) => child.contains(node));
  }

  closest(selector: string) {
    let node: FakeElement | null = this;
    while (node) {
      if (matchesSelector(node, selector)) return node;
      node = node.parentElement;
    }
    return null;
  }

  setAttribute(name: string, value: string) {
    this.attrs[name] = value;
    if (name === 'class') this.className = value;
    if (name === 'id') this.id = value;
  }

  removeAttribute(name: string) { delete this.attrs[name]; }

  getAttribute(name: string) { return this.attrs[name] ?? null; }

  addEventListener() {}

  focus() {}

  getBoundingClientRect() {
    return { top: 0, bottom: 0, left: 0, right: 0, width: 0, height: 0 };
  }

  querySelectorAll(selector: string) {
    const out: FakeElement[] = [];
    const visit = (el: FakeElement) => {
      if (matchesSelector(el, selector)) out.push(el);
      for (const child of el.children) visit(child);
    };
    for (const child of this.children) visit(child);
    return out;
  }

  set innerHTML(value: string) {
    for (const child of this.children) child.parentElement = null;
    this.children.length = 0;
    const token = /<\/?([a-z0-9-]+)\b([^>]*)>|([^<]+)/gi;
    let match: RegExpExecArray | null;
    while ((match = token.exec(value))) {
      if (match[3] !== undefined) continue;
      if (match[0].startsWith('</')) continue;
      const attrs = match[2] || '';
      const child = new FakeElement(match[1]);
      child.className = attrs.match(/\bclass="([^"]+)"/)?.[1] || '';
      for (const attr of attrs.matchAll(/\b([a-z0-9-]+)="([^"]*)"/gi)) {
        if (attr[1] !== 'class') child.attrs[attr[1]] = attr[2];
      }
      this.appendChild(child);
    }
  }
}

function openMenu(event: Record<string, unknown>, options: Record<string, unknown> = {}) {
  const body = new FakeElement('body');
  const document = {
    body,
    activeElement: null,
    createElement: (tag: string) => new FakeElement(tag),
    addEventListener: () => {},
    getElementById: () => null,
  };
  const window = { innerWidth: 1280, innerHeight: 800, addEventListener: () => {} };
  const sandbox: Record<string, unknown> = {
    window,
    document,
    createLogger: () => ({ warn() {}, info() {}, error() {} }),
    uiButton: ({ label }: { label: string }) => `<button class="context-menu-item">${label}</button>`,
  };
  vm.runInNewContext(source, sandbox);
  (window as unknown as { showContextMenu: Function }).showContextMenu(
    event, [{ label: '删除', onClick: () => {} }], options,
  );
  const menu = body.children.find((el) => el.className.includes('context-menu'));
  if (!menu) throw new Error('menu not appended');
  return menu;
}

function chain(classes: string[]) {
  const body = new FakeElement('body');
  let parent: FakeElement = body;
  const nodes: FakeElement[] = [];
  for (const className of classes) {
    const node = new FakeElement('div');
    node.className = className;
    parent.appendChild(node);
    nodes.push(node);
    parent = node;
  }
  return { leaf: nodes[nodes.length - 1], body };
}

describe('context menu above modal overlays', () => {
  it('legacy .modal-overlay dialog lifts the menu above the dimmer', () => {
    const { leaf } = chain(['modal-overlay', 'modal modal-standard']);
    const menu = openMenu({ target: leaf, clientX: 10, clientY: 20 });
    expect(menu.className).toContain('context-menu--above-modal');
  });

  it('shared .ui-modal dialog lifts a trigger-anchored menu', () => {
    const { leaf } = chain(['ui-dialog-overlay', 'ui-modal']);
    const menu = openMenu({}, { trigger: leaf });
    expect(menu.className).toContain('context-menu--above-modal');
  });

  it('menus opened from the plain page keep the default layer', () => {
    const { leaf } = chain(['conversation-list']);
    const menu = openMenu({ target: leaf, clientX: 10, clientY: 20 });
    expect(menu.className).not.toContain('context-menu--above-modal');
  });
});