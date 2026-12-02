import { describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as vm from 'node:vm';

const source = fs.readFileSync(
  path.join(__dirname, '../../src/renderer/modules/conversation.js'),
  'utf8',
);

function extractFunction(name: string): string {
  const marker = `function ${name}`;
  const start = source.indexOf(marker);
  if (start < 0) throw new Error(`missing ${name}`);
  let parenDepth = 0;
  let signatureEnd = -1;
  let quote = '';
  let escaped = false;
  for (let i = start; i < source.length; i += 1) {
    const ch = source[i];
    if (quote) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === quote) quote = '';
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') { quote = ch; continue; }
    if (ch === '(') parenDepth += 1;
    else if (ch === ')') {
      parenDepth -= 1;
      if (parenDepth === 0) { signatureEnd = i; break; }
    }
  }
  const braceStart = source.indexOf('{', signatureEnd);
  let depth = 0;
  for (let i = braceStart; i < source.length; i += 1) {
    const ch = source[i];
    if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) return source.slice(start, i + 1);
    }
  }
  throw new Error(`unterminated ${name}`);
}

const constSource = 'const _USER_BUBBLE_CLAMP_MAX_HEIGHT = 320;';

interface FakeEl {
  tagName: string;
  className: string;
  dataset: Record<string, string>;
  attrs: Record<string, string>;
  handlers: Record<string, (...args: unknown[]) => void>;
  textContent: string;
  innerHTML: string;
  isConnected: boolean;
  classList: {
    add(cls: string): void;
    remove(cls: string): void;
    contains(cls: string): boolean;
    toggle(cls: string, force?: boolean): void;
  };
  setAttribute(name: string, value: string): void;
  addEventListener(type: string, fn: (...args: unknown[]) => void): void;
  querySelector(sel: string): FakeEl | null;
}

function makeEl(tag: string): FakeEl {
  const el: FakeEl = {
    tagName: tag,
    className: '',
    dataset: {},
    attrs: {},
    handlers: {},
    textContent: '',
    innerHTML: '',
    isConnected: true,
    classList: {
      add(cls: string) { if (!(` ${el.className} `).includes(` ${cls} `)) el.className = `${el.className} ${cls}`.trim(); },
      remove(cls: string) { el.className = (` ${el.className} `).replace(` ${cls} `, ' ').trim(); },
      contains(cls: string) { return (` ${el.className} `).includes(` ${cls} `); },
      toggle(cls: string, force?: boolean) {
        const has = el.classList.contains(cls);
        const target = force === undefined ? !has : force;
        if (target && !has) el.classList.add(cls);
        if (!target && has) el.classList.remove(cls);
      },
    },
    setAttribute(name: string, value: string) { el.attrs[name] = value; },
    addEventListener(type: string, fn: (...args: unknown[]) => void) { el.handlers[type] = fn; },
    querySelector() { return null; },
  };
  return el;
}

function runFunctions(names: string[], context: Record<string, unknown>, withConst = true): Record<string, any> {
  const parts = [
    ...(withConst ? [constSource] : []),
    ...names.map((name) => extractFunction(name)),
  ];
  const code = `${parts.join('\n')}\n;({${names.join(',')}});`;
  return vm.runInNewContext(code, context) as Record<string, any>;
}

const translate = (key: string) => (key === 'chat.user_bubble_expand' ? '展开全文' : '收起');

describe('user bubble clamp', () => {
  it('折叠/展开切换气泡状态、按钮文案与 aria', () => {
    const { _setUserBubbleClamped } = runFunctions(['_setUserBubbleClamped'], { t: translate });
    const bubble = makeEl('div');
    bubble.className = 'chat-bubble';
    const bar = makeEl('div');
    bar.className = 'chat-bubble-clamp-bar';
    const btn = makeEl('button');
    bar.querySelector = (sel) => (sel === '.chat-bubble-clamp-toggle' ? btn : null);
    const msgDiv = makeEl('div');
    msgDiv.className = 'chat-message user';
    msgDiv.querySelector = (sel) => {
      if (sel === '.chat-bubble') return bubble;
      if (sel === '.chat-bubble-clamp-bar') return bar;
      return null;
    };

    _setUserBubbleClamped(msgDiv, true);
    expect(bubble.classList.contains('is-bubble-clamped')).toBe(true);
    expect(msgDiv.classList.contains('is-bubble-clamped')).toBe(true);
    expect(bar.dataset.expanded).toBe('0');
    expect(btn.textContent).toBe('展开全文');
    expect(btn.attrs['aria-expanded']).toBe('false');

    _setUserBubbleClamped(msgDiv, false);
    expect(bubble.classList.contains('is-bubble-clamped')).toBe(false);
    expect(msgDiv.classList.contains('is-bubble-clamped')).toBe(false);
    expect(bar.dataset.expanded).toBe('1');
    expect(btn.textContent).toBe('收起');
    expect(btn.attrs['aria-expanded']).toBe('true');
  });

  it('按渲染高度决定是否折叠：超高折叠、不超高不动、编辑态跳过', () => {
    const bubble = makeEl('div');
    bubble.className = 'chat-bubble';
    (bubble as unknown as { scrollHeight: number }).scrollHeight = 480;
    const msgDiv = makeEl('div');
    msgDiv.className = 'chat-message user';
    msgDiv.querySelector = (sel) => (sel === '.chat-bubble' ? bubble : null);
    const ensure = vi.fn(() => ({}));
    const set = vi.fn();
    const rafCallbacks: Array<() => void> = [];
    const { _applyUserBubbleClamp } = runFunctions(['_applyUserBubbleClamp'], {
      _ensureUserBubbleClampBar: ensure,
      _setUserBubbleClamped: set,
      requestAnimationFrame: (cb: () => void) => { rafCallbacks.push(cb); },
    });

    _applyUserBubbleClamp(msgDiv);
    expect(ensure).toHaveBeenCalledTimes(1);
    expect(set).toHaveBeenCalledWith(msgDiv, true);

    bubble.scrollHeight = 200;
    ensure.mockClear();
    set.mockClear();
    _applyUserBubbleClamp(msgDiv);
    expect(ensure).not.toHaveBeenCalled();
    expect(set).not.toHaveBeenCalled();

    bubble.scrollHeight = 480;
    msgDiv.classList.add('is-message-editing');
    _applyUserBubbleClamp(msgDiv);
    expect(set).not.toHaveBeenCalled();
    msgDiv.classList.remove('is-message-editing');

    msgDiv.isConnected = false;
    _applyUserBubbleClamp(msgDiv);
    expect(set).not.toHaveBeenCalled();
    expect(rafCallbacks).toHaveLength(1);
    msgDiv.isConnected = true;
    rafCallbacks[0]();
    expect(set).toHaveBeenCalledWith(msgDiv, true);
  });
});