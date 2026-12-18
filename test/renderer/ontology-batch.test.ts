import { expect, it } from 'vitest';
import { loadOntologyBatch } from '../../src/renderer-next/src/api/ontologyBatch';
import type { OntologyMdDocument } from '../../src/renderer-next/src/api/cognitionOntology';

const rows = Array.from({ length: 12 }, (_, i) => ({ id: String(i), version: 2, status: 'active' as const }));
const doc = (id: string, version = 2, status = 'active') =>
  ({ id, parsed: { meta: { id, version, status } } }) as OntologyMdDocument;
const active = () => true;

it('limits pending reads, preserves source order and reports individual failures', async () => {
  let pending = 0;
  let peak = 0;
  const cache = new Map<string, OntologyMdDocument>();
  const result = await loadOntologyBatch(rows, cache, async id => {
    peak = Math.max(peak, ++pending);
    await new Promise(resolve => setTimeout(resolve, id === '0' ? 16 : 1));
    pending--;
    if (id === '5') throw new Error('unavailable');
    return doc(id);
  }, active);
  expect(peak).toBe(4);
  expect(result?.docs.map(d => d.id)).toEqual(rows.map(row => row.id).filter(id => id !== '5'));
  expect(result?.failed).toEqual(['5']);
  expect(cache.has('5')).toBe(false);
});

it.each(['account', 'unmount'])('stops queue and drops delayed writes on %s change', async change => {
  let account = 0;
  let mounted = true;
  const cache = new Map<string, OntologyMdDocument>();
  const requests: string[] = [];
  const pending = loadOntologyBatch(rows, cache, async id => {
    requests.push(id);
    return doc(id);
  }, () => account === 0 && mounted);
  if (change === 'account') account++;
  else mounted = false;
  cache.set('1', doc('1', 3));
  expect(await pending).toBeUndefined();
  expect(requests).toEqual(['0', '1', '2', '3']);
  expect([...cache.values()]).toEqual([doc('1', 3)]);
});

it('validates identity, lifecycle and version, and never overwrites concurrent edits', async () => {
  const cache = new Map([['0', doc('0')], ['1', doc('1', 1)], ['2', doc('2', 2, 'archived')]]);
  const seen: string[] = [];
  const result = await loadOntologyBatch(rows.slice(0, 7), cache, async id => {
    seen.push(id);
    if (id === '3') return doc('wrong');
    if (id === '4') return doc(id, 1);
    if (id === '5') return doc(id, 2, 'archived');
    if (id === '6') cache.set(id, doc(id, 3));
    return doc(id);
  }, active);
  expect(seen).toEqual(['1', '2', '3', '4', '5', '6']);
  expect(result?.docs).toEqual([doc('0'), doc('1'), doc('2')]);
  expect(result?.failed.sort()).toEqual(['3', '4', '5', '6']);
  expect(cache.get('6')).toEqual(doc('6', 3));
  expect(cache.has('wrong')).toBe(false);
  expect((await loadOntologyBatch(rows.slice(0, 1), cache, async () => doc('wrong'), active, true))?.failed).toEqual(['0']);
});
