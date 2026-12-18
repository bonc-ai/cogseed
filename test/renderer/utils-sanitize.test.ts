// XSS hardening for the markdown link builders in the React document formatter.
//
// Two layers defend the chat renderer against stored XSS (untrusted text:
// user input, LLM output, iOS relay commands, marketplace/skill/KB content):
//   1. DOMPurify on every renderMarkdown output + the isHtmlSnippet path
//      (DOM-side, not unit-tested here — DOMPurify ships its own suite and
//      needs a real DOM; the Node test env has none).
//   2. The PURE layer tested below: `_safeHref` scheme allow-list + escaping
//      the href into the attribute, so `javascript:`/`data:` never reach the
//      DOM and a quoted URL can't break out of `href="..."` even before
//      DOMPurify runs.
//
// The matching and look-alike non-matching fixtures below pin both the
// clickable shapes that MUST survive and resource-only/private shapes that
// MUST NOT become top-level links. Media protocols remain valid for src.

import { afterEach, describe, it, expect, vi } from 'vitest';
import { _safeHref, inlineFormat, sanitizeHtml } from '../../src/renderer-next/src/components/markdown';
import { documentIcon } from '../../src/renderer-next/src/components/documentControls';

afterEach(() => {
  delete (globalThis as typeof globalThis & { DOMPurify?: unknown }).DOMPurify;
  // 有测试会造一个 window 来模拟浏览器侧；不清掉会污染后续用例的判定。
  delete (globalThis as typeof globalThis & { window?: unknown }).window;
});

describe('_safeHref — safe URI allow-list', () => {
  it('keeps standard safe schemes', () => {
    for (const u of [
      'https://example.com/a?b=1&c=2',
      'http://x.com',
      'mailto:a@b.com',
      'tel:+1234567890',
      'sms:+1234567890',
      'callto:+1234567890',
      'xmpp:a@b.com',
    ]) expect(_safeHref(u)).toBe(u);
  });

  it("does not expose the app's resource-only schemes as top-level links", () => {
    for (const u of [
      'chat-media://local/Users/test/car.png',
      'chat-app://app/123/index.html',
      'kb-file://doc/intro.md',
      'blob:https://app/9f2c-uuid',
      'cid:part-1',
    ]) expect(_safeHref(u)).toBe('');
  });

  it('keeps in-page anchors but drops ambiguous relative/path refs', () => {
    expect(_safeHref('#anchor')).toBe('#anchor');
    for (const u of ['/abs/path', './rel', '../up', 'plain/path']) {
      expect(_safeHref(u)).toBe('');
    }
  });

  it('drops javascript: / data: / vbscript: / file: (any case, leading ws)', () => {
    for (const u of [
      'javascript:alert(1)',
      'JaVaScRiPt:alert(document.cookie)',
      '  javascript:alert(1)',
      'data:text/html,<script>alert(1)</script>',
      'vbscript:msgbox(1)',
      'file:///etc/passwd',
    ]) expect(_safeHref(u)).toBe('');
  });

  it('handles null / undefined / empty', () => {
    expect(_safeHref(null as unknown as string)).toBe('');
    expect(_safeHref(undefined as unknown as string)).toBe('');
    expect(_safeHref('')).toBe('');
  });
});

describe('inlineFormat — markdown link XSS hardening', () => {
  it('renders a normal https link with the href intact', () => {
    const out = inlineFormat('[click](https://x.com)');
    expect(out).toContain('href="https://x.com"');
    expect((out.match(/<a /g) || []).length).toBe(1);
  });

  it('drops a javascript: link href (no live scheme in output)', () => {
    const out = inlineFormat('[tap](javascript:alert(document.cookie))');
    expect(out).not.toMatch(/href="javascript:/i);
    expect(out).not.toContain('<a ');
    expect(out).toContain('tap');
  });

  it('escapes a quote in the URL so it cannot break out of href=""', () => {
    const out = inlineFormat('[x](https://a.com"onmouseover=alert(1)');
    // The raw attribute-breakout sequence must not appear; the quote is encoded.
    expect(out).not.toContain('a.com"onmouseover');
    expect(out).toContain('&quot;');
  });

  it('renders a non-media app protocol reference as inert text', () => {
    const out = inlineFormat('[clip](chat-media://local/Users/test/notes.txt)');
    expect(out).toBe('clip');
  });

  it('keeps anchors in-page and external schemes in a separate browsing context', () => {
    expect(inlineFormat('[section](#details)')).toContain('href="#details"');
    expect(inlineFormat('[section](#details)')).not.toContain('target="_blank"');
    expect(inlineFormat('[mail](mailto:a@b.com)')).toContain('target="_blank"');
  });

  it('escapes the href in <url> autolinks', () => {
    const out = inlineFormat('<https://x.com/?a=1&b=2>');
    expect((out.match(/<a /g) || []).length).toBe(1);
    expect(out).toContain('&amp;'); // & in the query is entity-escaped
    expect(out).not.toContain('?a=1&b=2"'); // raw unescaped form absent
  });
});

describe('sanitizeHtml — 净化收口的两侧语义（安全审计 2026-09-21）', () => {
  it('escapes untrusted markup even without a DOM, independently of the pure formatter', () => {
    expect(sanitizeHtml('<p>hi</p>')).toBe('&lt;p&gt;hi&lt;/p&gt;');
    expect(sanitizeHtml(null as unknown as string)).toBe('');
  });

  it('🔴 浏览器（有 window）但 DOMPurify 缺席：必须转义，绝不原样放行', () => {
    // 回归防线：加固前这里是 `return s`，即把原始 HTML 交给主框架的 innerHTML。
    // renderMarkdownFull 末尾这次 sanitizeHtml 是全部消息渲染的唯一净化点，
    // 而主框架握有 window.cogseed.invoke —— 原样放行 = 任意 IPC 交给注入脚本。
    (globalThis as typeof globalThis & { window?: unknown }).window = {};

    const out = sanitizeHtml('<img src=x onerror="alert(1)"><script>alert(2)</script>');

    expect(out).not.toContain('<img');
    expect(out).not.toContain('<script');
    expect(out).toContain('&lt;img');
    // 降级为文本而不是丢空串：内容仍可读，避免被误判成「渲染坏了」。
    expect(out).toContain('alert(1)');
  });

  it('DOMPurify 在位时仍然走净化（不是一律转义）', () => {
    const sanitize = vi.fn(() => '<p>clean</p>');
    (globalThis as typeof globalThis & { DOMPurify?: unknown }).DOMPurify = { sanitize, addHook: vi.fn() };

    expect(sanitizeHtml('<p onclick="x()">clean</p>')).toBe('<p>clean</p>');
    expect(sanitize).toHaveBeenCalledTimes(1);
    expect(sanitize.mock.calls[0][1].ADD_ATTR).toEqual(['target']);
  });
});

describe('connector icons use only the bundled catalog', () => {
  it.each([
    '<svg onload="alert(1)"></svg>',
    '<img src=x onerror=alert(1)>',
    '<svg><script>alert(1)</script><path /></svg>',
    'constructor', '__proto__', 'https://example.org/icon.svg',
  ])('never interprets a supplied icon name as markup or a URL (%s)', value => {
    const actual = documentIcon(value, 'ui-icon');
    expect(actual).toBe(documentIcon('info', 'ui-icon'));
    expect(actual).not.toContain(value);
    expect(actual).not.toContain('<image');
    expect(actual).not.toContain('<foreignObject');
  });

  it('renders a known connector from a local resource', () => {
    const actual = documentIcon('connector-email-163', 'ui-icon');
    expect(actual).toContain('is-connector-email-163');
    expect(actual).toContain('<img');
    expect(actual).not.toContain('https://');
  });
});
