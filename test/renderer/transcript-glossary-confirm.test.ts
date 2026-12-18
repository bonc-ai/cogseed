import { afterEach, describe, expect, it, vi } from 'vitest';
import { glossaryDecisions, optionId, watchGlossary, type Card } from '../../src/renderer-next/src/components/glossaryDecisions';

const item = { entryRef: 'a', wrong: 'A', correct: 'B', action: 'replace' as const, context: 'A B', count: 2 };
const token = { cid: 'chat', confirm_id: 'one', items: [item, { ...item, entryRef: 'b' }] };
function fixture(withPush = true) {
  let active = true;
  const off = vi.fn();
  let push!: (data: Record<string, unknown>) => void;
  let resolve!: (data: unknown[]) => void;
  const queue = new Promise<unknown[]>(done => { resolve = done; });
  const render = vi.fn<(rows: Card[]) => void>();
  const closed = new Set<string>();
  const stop = watchGlossary(new Set(['chat', 'other']), () => active, closed, withPush ? {
    onPushEvent(name, handler) { expect(name).toBe('transcript_glossary.confirmation_required'); push = handler; return off; },
  } : undefined, cid => cid === 'chat' ? queue : Promise.resolve([]), render);
  return { stop, off, push, render, closed, changeUser: () => { active = false; },
    read: () => render.mock.calls.at(-1)?.[0] ?? [],
    async deliver(rows: unknown[]) { resolve(rows); await queue; } };
}
afterEach(() => vi.useRealTimers());

describe('correction visibility and history', () => {
  it('recovers valid entries without a push bridge and isolates invalid neighbours', async () => {
    const f = fixture(false);
    await f.deliver([{ ...token, items: [item, item] }, null, token, { ...token, cid: 'other' }]);
    expect(f.read()).toMatchObject([token]);
    f.stop();
  });
  it('counts a repeated push and pending read once, even for an empty announcement', async () => {
    const f = fixture();
    const empty = { ...token, items: [] };
    f.push(empty); f.push(empty); await f.deliver([empty]);
    expect(f.render).toHaveBeenCalledOnce();
    expect(f.read()).toHaveLength(1);
    expect(glossaryDecisions(f.read(), new Set(), true)).toEqual([]);
  });
  it.each(['stop', 'changeUser'] as const)('drops late pushes and replies after %s', async reason => {
    const f = fixture();
    f[reason]();
    f.push(token);
    await f.deliver([token]);
    expect(f.render).not.toHaveBeenCalled();
    if (reason === 'stop') expect(f.off).toHaveBeenCalledOnce();
  });
  it('does not revive a text-confirmed token when pending is delayed', async () => {
    const f = fixture();
    f.push({ ...token, status: 'resolved', accepted: ['a'] });
    await f.deliver([token]);
    f.push(token);
    expect(f.render).not.toHaveBeenCalled();
  });
  it('ignores foreign confirmations and cannot submit an acknowledged item', () => {
    const f = fixture();
    f.push(token);
    f.push({ ...token, cid: 'other', status: 'resolved', accepted: ['a'] });
    expect(f.read()[0].resolved).toBeUndefined();
    f.push({ ...token, status: 'resolved', accepted: ['b'] });
    expect(f.read()[0].resolved).toEqual(['b']);
    expect(glossaryDecisions(f.read(), new Set(), true)).toEqual([]);
  });
  it('groups short bursts only within one conversation and never adds rows to an in-flight batch', () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const f = fixture();
    f.push(token);
    f.push({ ...token, confirm_id: 'two' });
    f.push({ ...token, cid: 'other', confirm_id: 'three' });
    const [one, two, three] = f.read();
    expect(one.batch).toBe(two.batch);
    expect(one.batch).not.toBe(three.batch);
    f.closed.add(one.batch);
    f.push({ ...token, confirm_id: 'four' });
    expect(f.read()[3].batch).not.toBe(one.batch);
    vi.setSystemTime(Date.now() + 1001);
    f.push({ ...token, confirm_id: 'five' });
    expect(f.read()[4].batch).not.toBe(f.read()[3].batch);
  });
});

describe('correction decisions', () => {
  const row = { ...token, batch: 'batch' };
  it.each([
    [[], false, []],
    [['foreign'], false, []],
    [['a'], false, [{ confirm_id: 'one', accepted: ['a'], accept_all: false }]],
    [['b', 'a'], false, [{ confirm_id: 'one', accepted: ['a', 'b'], accept_all: true }]],
    [['a', 'b'], true, [{ confirm_id: 'one', accepted: [], accept_all: false }]],
  ] as const)('applies only the explicit choice %j with none=%s', (selected, none, expected) => {
    expect(glossaryDecisions([row], new Set(selected.map(ref => optionId(row, ref))), none)).toEqual(expected);
  });
});
