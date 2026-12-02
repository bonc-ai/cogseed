import { describe, it, expect } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as vm from 'node:vm';

const source = fs.readFileSync(path.join(__dirname, '../../src/renderer/modules/conversation.js'), 'utf8');
const styleSource = fs.readFileSync(path.join(__dirname, '../../src/renderer/style.css'), 'utf8');
// Real module via the CJS test bridge — the same object the browser gets on
// `window.conversationMetrics` (classic-script exposure at file bottom).
const conversationMetrics = require('../../src/renderer/modules/conversation-metrics.js') as {
  messageMetricsLine: (m: unknown) => Record<string, unknown> | null;
  formatDuration: (ms: number) => string;
};

function extractFunction(name: string): string {
  const marker = `function ${name}`;
  const start = source.indexOf(marker);
  if (start < 0) throw new Error(`missing ${name}`);
  const braceStart = source.indexOf('{', start);
  if (braceStart < 0) throw new Error(`missing body for ${name}`);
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

// Minimal DOM stand-ins: _mountMsgMeta only needs createElement, the node's
// dataset/className/textContent/title, plus querySelector/appendChild on the
// message host (`ph`). Meta lives INSIDE the `[data-role="msg-actions"]` row
// (2026-08-27: same line as the copy/quote icons, right-aligned), so
// querySelector resolves both `[data-role=...]` lookups against children.
function makeNode(): Record<string, unknown> {
  const node: Record<string, unknown> & { children: Array<Record<string, unknown>> } = {
    children: [],
    dataset: {},
    className: '',
    title: '',
    appendChild(child: Record<string, unknown>) {
      node.children.push(child);
      return child;
    },
    querySelector(sel: string) {
      const m = /^\[data-role="([^"]+)"\]$/.exec(sel);
      if (!m) return null;
      return node.children
        .find((c) => (c.dataset as Record<string, string>).role === m[1]) || null;
    },
  };
  Object.defineProperty(node, 'textContent', {
    get() {
      const own = (node as { text?: string }).text || '';
      return own + node.children.map((c) => String(c.textContent)).join('');
    },
    set(text: string) {
      // `= ''` clears children like the real DOM (idempotent re-mount path).
      (node as { text?: string }).text = text;
      if (text === '') node.children.length = 0;
    },
  });
  return node;
}

function loadMountMsgMeta(): (ph: Record<string, unknown>, metrics: unknown, ts?: string) => void {
  return vm.runInNewContext(`
    ${extractFunction('_mountMsgMeta')}
    _mountMsgMeta;
  `, {
    window: {
      conversationMetrics,
    },
    document: { createElement: () => makeNode() },
    // Task 8: _mountMsgMeta's tail now refreshes the session stats line.
    // This suite scopes to the per-message meta node — the stats behavior
    // itself lives in conversation-session-stats.test.ts.
    _refreshSessionStats: () => {},
    // formatTime is a classic-script top-level function in utils.js; the
    // timestamp segment only needs to prove the wiring, not the clock format.
    formatTime: (iso: string) => `TS(${iso})`,
    // The real renderer i18n helper is a classic-script top-level function
    // (`t` in i18n.js), not a property on window — mirror that lexical
    // environment so the stub can't paper over a missing global.
    t: (k: string, vars: Record<string, string>) => `${k}|${vars ? JSON.stringify(vars) : ''}`,
  });
}

const FULL_METRICS = {
  startedAt: 1_000,
  firstTokenAt: 2_500,
  completedAt: 10_000,
  usage: { inputTokens: 1_200, outputTokens: 340, cacheReadTokens: 8_000, cacheWriteTokens: 0 },
  toolCalls: 0,
};

describe('conversation message metrics line', () => {
  it('has hover-show CSS next to the chat-msg-actions rules', () => {
    expect(styleSource).toContain('.chat-msg-meta');
    // Meta lives inside the actions row, so the reveal selectors are
    // descendant (not direct-child) lookups.
    expect(styleSource).toContain('#panel-conversation .chat-message:hover .chat-msg-meta');
    expect(styleSource).toContain('#panel-conversation .chat-message:focus-within .chat-msg-meta');
    // Right-aligned on the icons' line: flex order + auto margin.
    expect(styleSource).toMatch(/\.chat-msg-meta\s*\{[^}]*order:\s*9/);
    expect(styleSource).toMatch(/\.chat-msg-meta\s*\{[^}]*margin-left:\s*auto/);
  });

  it('renders a single msg-meta node inside the actions row', () => {
    const mount = loadMountMsgMeta();
    const ph = makeNode() as { children: Array<Record<string, unknown>>; appendChild(c: Record<string, unknown>): unknown };
    mount(ph, FULL_METRICS);
    // The lazily-created actions row is the meta's only container on ph.
    expect(ph.children.length).toBe(1);
    const row = ph.children[0] as {
      className: string;
      dataset: Record<string, string>;
      children: Array<Record<string, unknown>>;
    };
    expect(row.className).toBe('chat-msg-actions');
    expect(row.dataset.role).toBe('msg-actions');
    expect(row.children.length).toBe(1);
    const meta = row.children[0] as {
      className: string;
      dataset: Record<string, string>;
      title: string;
      children: Array<Record<string, unknown>>;
    };
    expect(meta.className).toBe('chat-msg-meta');
    expect(meta.dataset.role).toBe('msg-meta');
    // Segment structure: .mseg > (.k label + .v mono value) — the same
    // label/value language as the session stats bar.
    const segTexts = (meta.children as Array<Record<string, unknown>>).map((seg) => {
      const parts = (seg.children as Array<Record<string, unknown>>)
        .map((c) => String(c.textContent)).join('+');
      return `${String(seg.className)}:${parts}`;
    });
    expect(segTexts.some((s) => s.startsWith('mseg:') && s.includes('chat.metrics.durationK|'))).toBe(true);
    expect(segTexts.some((s) => s.includes('chat.metrics.ttftK|'))).toBe(true);
    // 速率段停显：tok/s 不再渲染（口径反复不收敛，见 conversation-metrics.js）。
    expect(segTexts.some((s) => s.includes('tok/s'))).toBe(false);
    // fixture 带 cacheRead → 主读数走拆分模板（fresh 输入 + 缓存读标注），
    // 不再把缓存并入"输入"（4a：合并展示造成"输入过大"误读）。
    expect(segTexts.some((s) => s.includes('chat.metrics.tokensK|') && s.includes('chat.metrics.tokensVCache|'))).toBe(true);
    expect(segTexts.some((s) => s.includes('chat.metrics.tokensV|'))).toBe(false);
    // Hover tooltip 对齐 DeepSeek 官方 harness 四字段：未缓存输入 / 缓存读取 /
    // 缓存命中（+缓存写）。
    expect(meta.title).toContain('未缓存输入');
    expect(meta.title).toContain('缓存读取 8K tok');
    expect(meta.title).toContain('缓存命中');

    // Idempotent re-mount (e.g. finalize then refresh) updates, never duplicates.
    mount(ph, FULL_METRICS);
    expect(ph.children.length).toBe(1);
    expect(row.children.length).toBe(1);
    // 缓存命中率段（2026-09-08 显示分层）加入后共 4 段。
    expect((meta.children as Array<Record<string, unknown>>).length).toBe(4);
  });

  it('cache accounting: actual message meta hides incomplete ratios while retaining labeled observations', () => {
    const mount = loadMountMsgMeta();
    const ph = makeNode() as { children: Array<Record<string, unknown>> };
    mount(ph, { ...FULL_METRICS, usage: { inputTokens: 50, outputTokens: 10, cacheReadTokens: 100 } });
    const meta = (ph.children[0].children as Array<Record<string, unknown>>)[0];
    expect(meta.textContent).toContain('chat.metrics.tokensV|{"i":"≥150","o":"10"}');
    expect(meta.textContent).not.toContain('tokensVCache');
    expect(meta.textContent).not.toContain('0%');
    expect(meta.textContent).not.toContain('null');
    expect(meta.title).toContain('未缓存输入 50 tok');
    expect(meta.title).toContain('缓存读取 100 tok');
    expect(meta.title).not.toContain('缓存命中');
    expect(meta.title).not.toContain('缓存写');
    // Same real mount path on history/finalize refresh recovers precise usage.
    mount(ph, { ...FULL_METRICS, usage: { inputTokens: 50, outputTokens: 10, cacheReadTokens: 100, cacheWriteTokens: 50 } });
    expect(meta.textContent).toContain('"h":"50%"');
    expect(meta.textContent).toContain('tokensVCache');
  });

  it('authoritative complete input: real message meta shows a >50% badge without write and removes it when read disappears', () => {
    const mount = loadMountMsgMeta();
    const ph = makeNode() as { children: Array<Record<string, unknown>> };
    mount(ph, { ...FULL_METRICS, usage: { totalInputTokens: 200, outputTokens: 10, cacheReadTokens: 120 } });
    const meta = (ph.children[0].children as Array<Record<string, unknown>>)[0];
    expect(meta.textContent).toContain('chat.metrics.tokensV|{"i":"200","o":"10"}');
    expect(meta.textContent).toContain('缓存 60%');
    expect(meta.textContent).not.toContain('tokensVCache');
    expect(meta.title).not.toContain('未缓存输入');
    expect(meta.title).not.toContain('缓存写');
    mount(ph, { ...FULL_METRICS, usage: { totalInputTokens: 200, outputTokens: 10 } });
    expect(meta.textContent).toContain('"i":"200"');
    expect(meta.textContent).not.toContain('缓存 60%');
    expect(meta.title).toBe('');
  });

  it('recovered SDK input: real message shows raw total and 80% without claiming fresh input', () => {
    const mount = loadMountMsgMeta();
    const ph = makeNode() as { children: Array<Record<string, unknown>> };
    mount(ph, { ...FULL_METRICS, usage: { inputTokens: 100, totalInputTokens: 100, cacheReadTokens: 80, outputTokens: 10 } });
    const meta = (ph.children[0].children as Array<Record<string, unknown>>)[0];
    expect(meta.textContent).toContain('chat.metrics.tokensV|{"i":"100","o":"10"}');
    expect(meta.textContent).toContain('缓存 80%');
    expect(meta.textContent).not.toContain('tokensVCache');
    expect(meta.title).not.toContain('未缓存输入');
    expect(meta.title).not.toContain('缓存写');
    mount(ph, { ...FULL_METRICS, usage: { totalInputTokens: 100, outputTokens: 10 } });
    expect(meta.title).toBe('');
    expect(meta.textContent).not.toContain('缓存 80%');
  });

  it('produces no msg-meta node for messages without metrics', () => {
    const mount = loadMountMsgMeta();
    const ph = makeNode() as { children: Array<Record<string, unknown>> };
    mount(ph, undefined);
    mount(ph, null);
    // Valid shape but unusable (no timestamps / no usage) → still no node.
    mount(ph, { startedAt: 'x' });
    expect(ph.children.length).toBe(0);
  });

  it('appends the message timestamp as the last segment', () => {
    const mount = loadMountMsgMeta();
    const ph = makeNode() as { children: Array<Record<string, unknown>> };
    mount(ph, FULL_METRICS, '2026-11-30T10:00:00.000Z');
    const meta = (ph.children[0].children as Array<Record<string, unknown>>)[0];
    const segs = meta.children as Array<Record<string, unknown>>;
    const last = segs[segs.length - 1];
    const lastParts = (last.children as Array<Record<string, unknown>>)
      .map((c) => String(c.textContent)).join('+');
    expect(lastParts).toBe('TS(2026-11-30T10:00:00.000Z)');

    // Time alone keeps the row alive: messages without usage still show when
    // they were sent instead of dropping the timestamp entirely.
    const timeOnly = makeNode() as { children: Array<Record<string, unknown>> };
    mount(timeOnly, null, '2026-11-30T10:00:00.000Z');
    const row = timeOnly.children[0] as { children: Array<Record<string, unknown>> };
    const metaOnly = row.children[0] as Record<string, unknown>;
    expect(metaOnly.textContent).toBe('TS(2026-11-30T10:00:00.000Z)');
    expect(metaOnly.title).toBe('');
  });

  it('declares chat.metrics.* keys in all four locales', () => {
    for (const locale of ['zh', 'en', 'ja', 'pt']) {
      const raw = JSON.parse(fs.readFileSync(
        path.join(__dirname, `../../src/renderer/locales/${locale}.json`),
        'utf8',
      )) as Record<string, string>;
      expect(raw['chat.metrics.durationK'], `${locale}.durationK`).toBeTruthy();
      expect(raw['chat.metrics.ttftK'], `${locale}.ttftK`).toBeTruthy();
      expect(raw['chat.metrics.tokensK'], `${locale}.tokensK`).toBeTruthy();
      expect(raw['chat.metrics.tokensV'], `${locale}.tokensV`).toBeTruthy();
    }
  });

  it('mounts both code paths: streaming finalize and history append', () => {
    // Contract: the finalize placeholder path and the appendChatMessage history
    // path both sync `._msgMetrics` and call `_mountMsgMeta`.
    const finalizeCalls = source.match(/ph\._msgMetrics = gm\.metrics \|\| null;\s*\n\s*(?:ph\._msgExecMeta = [^\n]*\n\s*)?_mountMsgMeta\(ph, gm\.metrics, gm\.ts\);/);
    const historyCalls = source.match(/msgDiv\._msgMetrics = message\.metrics \|\| null;\s*\n\s*(?:msgDiv\._msgExecMeta = [^\n]*\n\s*)?_mountMsgMeta\(msgDiv, message\.metrics, role === 'user' \? '' : \(message\.time \|\| ''\)\);/);
    expect(finalizeCalls).not.toBeNull();
    expect(historyCalls).not.toBeNull();
    // History gm → legacy conversion must carry the optional metrics field.
    expect(source).toContain('...(gm.metrics ? { metrics: gm.metrics } : {}),');
    // The module is exposed for the classic-script renderer and loaded before
    // conversation.js consumes it.
    const moduleSource = fs.readFileSync(path.join(__dirname, '../../src/renderer/modules/conversation-metrics.js'), 'utf8');
    expect(moduleSource).toContain('window.conversationMetrics = {');
    const htmlSource = fs.readFileSync(path.join(__dirname, '../../src/renderer/index.html'), 'utf8');
    const metricsIdx = htmlSource.indexOf('./modules/conversation-metrics.js');
    const convIdx = htmlSource.indexOf('./modules/conversation.js');
    expect(metricsIdx).toBeGreaterThan(-1);
    expect(convIdx).toBeGreaterThan(metricsIdx);
  });

  it('never references window.i18n (regression contract)', () => {
    // The renderer i18n helper `t` is a classic-script top-level function in
    // i18n.js — it is never attached to window and preload does not expose
    // it. Any `window.i18n` reference throws a TypeError at runtime on the
    // first metrics-bearing message.
    expect(source).not.toContain('window.i18n');
  });
});
