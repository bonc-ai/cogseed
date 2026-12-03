import { afterEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';

function harness() {
  const elements = new Map<string, any>();
  const element = (id: string) => {
    if (!elements.has(id)) elements.set(id, {
      innerHTML: '', value: '', style: {}, dataset: {}, classList: { toggle() {} },
      setAttribute() {}, removeAttribute() {}, querySelectorAll: () => [], querySelector: () => null,
      focus() {},
    });
    return elements.get(id);
  };
  const requests: Array<{ query: string; resolve: (value: any) => void }> = [];
  const apiFetch = vi.fn((_url: string, options: any) => new Promise((resolve) => {
    requests.push({ query: JSON.parse(options.body).query, resolve });
  }));
  const context: any = {
    document: { getElementById: element, querySelectorAll: () => [], contains: () => false },
    window: { addEventListener() {} }, localStorage: { getItem: () => null, setItem() {} },
    apiFetch, setTimeout, clearTimeout,
    escapeHtml: (s: string) => s,
    t: (key: string, args: any = {}) => `${key} ${args.query || ''}`,
  };
  vm.createContext(context);
  vm.runInContext(fs.readFileSync(path.resolve(__dirname, '../../src/renderer/modules/search.js'), 'utf8'), context);
  return { context, element, requests,
    reply(index: number, data: any) { requests[index].resolve({ json: async () => data }); },
  };
}

afterEach(() => vi.useRealTimers());

describe('global search request lifecycle', () => {
  it('does not render an old empty response during the next query debounce', async () => {
    vi.useFakeTimers();
    const h = harness();
    const first = h.context._runSearchNow('old');
    h.context._scheduleSearch('new');
    h.reply(0, { ok: true, results: [] });
    await first;
    expect(h.element('search-body').innerHTML).toContain('search.loading new');
    expect(h.element('search-body').innerHTML).not.toContain('search.no_results');
    await vi.advanceTimersByTimeAsync(150);
    expect(h.requests.map((r) => r.query)).toEqual(['old', 'new']);
    h.reply(1, { ok: true, results: [] });
    await vi.advanceTimersByTimeAsync(0);
    expect(h.element('search-body').innerHTML).toContain('search.no_results new');
  });

  it('keeps the history state after clearing input instead of accepting an old result', async () => {
    vi.useFakeTimers();
    const h = harness();
    const first = h.context._runSearchNow('old');
    h.context._scheduleSearch('');
    const emptyState = h.element('search-body').innerHTML;
    h.reply(0, { ok: true, results: [] });
    await first;
    await vi.advanceTimersByTimeAsync(200);
    expect(h.requests).toHaveLength(1);
    expect(h.element('search-body').innerHTML).toBe(emptyState);
    expect(emptyState).not.toContain('search.no_results');
  });

  it('ignores a failed request after closing the overlay and cancels queued searches', async () => {
    vi.useFakeTimers();
    const h = harness();
    const first = h.context._runSearchNow('old');
    h.context._scheduleSearch('new');
    h.context.closeGlobalSearch();
    const closedState = h.element('search-body').innerHTML;
    h.reply(0, { ok: false, error: 'OLD_FAILURE' });
    await first;
    await vi.advanceTimersByTimeAsync(200);
    expect(h.requests).toHaveLength(1);
    expect(h.element('search-body').innerHTML).toBe(closedState);
    expect(h.element('search-overlay').style.display).toBe('none');
  });
});
