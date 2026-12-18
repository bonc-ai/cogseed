import { expect, it } from 'vitest';
import {
  bezierEdge, buildGraphModel, layoutGraph, today, type GraphModel, type GraphRecord,
} from '../../src/renderer-next/src/components/ontologyGraphModel';

const base = {
  status: 'active', access: 'owner_only', source: { kind: 'user', label: 'sample' },
} as const;
const moduleRecord = (id: string): GraphRecord => ({
  ...base, id, kind: 'module', version: 1, scope: { kind: 'personal' }, name: `Personal · ${id}`,
});
const entity = (id: string): GraphRecord => ({
  ...base, id, kind: 'entity', moduleId: 'm', typeId: 'type', name: id,
});
const edge = (id: string, subjectId: string, target: string): GraphRecord => ({
  ...base, id, moduleId: 'm', kind: 'assertion', subjectId, definitionId: 'relation',
  certainty: 'confirmed', object: { kind: 'entity', id: target },
});
const ref = (id: string, from: string, to: string): GraphRecord => ({
  ...base, id, kind: 'reference', moduleId: from, targetModuleId: to, name: id,
});
function project(records: GraphRecord[], moduleId = 'm', showSchema = false) {
  return buildGraphModel({ records: Object.fromEntries(records.map(item => [item.id, item])) },
    moduleId, { at: '2026-12-16', showSchema });
}
function verifyPositions(model: GraphModel) {
  const positions = layoutGraph(model);
  expect(positions.size).toBe(model.nodes.length);
  const boxes = model.nodes.map(node => ({ ...node, ...positions.get(node.id)! }));
  for (const [index, box] of boxes.entries()) {
    expect(Number.isFinite(box.x) && Number.isFinite(box.y)).toBe(true);
    for (const other of boxes.slice(index + 1)) {
      if (box.x < other.x + other.w && other.x < box.x + box.w
        && box.y < other.y + other.h && other.y < box.y + box.h) {
        throw new Error(`overlap: ${box.id} / ${other.id}`);
      }
    }
  }
  return positions;
}

it('groups repeated references without conflating reverse edges or exposing archived modules', () => {
  const model = project([moduleRecord('m'), moduleRecord('n'), { ...moduleRecord('x'), status: 'archived' },
    ref('a', 'm', 'n'), ref('b', 'm', 'n'), ref('c', 'n', 'm'), ref('d', 'n', 'x'), ref('e', 'm', 'm')], '');
  expect(model.nodes.map(node => [node.title, node.isPrivate])).toEqual([['m', true], ['n', true]]);
  expect(model.edges.map(e => [e.from, e.to, e.count])).toEqual([['m', 'n', 2], ['n', 'm', 1]]);
  verifyPositions(model);
});

it('shows literal values on their subject, filters expired and future assertions, and keeps uncertainty distinct', () => {
  const model = project([moduleRecord('m'), entity('a'), entity('b'),
    { ...base, id: 'value', moduleId: 'm', kind: 'assertion', certainty: 'confirmed', subjectId: 'a',
      definitionId: 'attr', object: { kind: 'literal', valueType: 'text', value: 'long text' } },
    { ...edge('expired', 'a', 'b'), validity: { from: null, until: '2026-12-16', precision: 'day' } },
    { ...edge('future', 'b', 'a'), validity: { from: '2027-01', until: null, precision: 'month' } },
    { ...edge('current', 'a', 'b'), validity: { from: '2026-12-16', until: null, precision: 'day' } },
    edge('undated', 'b', 'a'),
    { ...base, id: 'inferred', moduleId: 'm', kind: 'assertion', certainty: 'inferred', subjectId: 'a',
      definitionId: 'relation', object: { kind: 'entity', id: 'b' }, validity: { from: '2026-12', until: null, precision: 'month' } },
  ]);
  expect(model.mode).toBe('dag');
  expect(model.nodes.map(node => node.id)).toEqual(['a', 'b']);
  expect(model.nodes[0].attrs?.[0].value).toBe('long text');
  expect(model.edges.map(e => [e.id, e.uncertain, e.unknownDate])).toEqual([
    ['current', false, false], ['inferred', true, false], ['undated', false, true],
  ]);
  verifyPositions(model);
});

it('preserves the root, rule anchor and optional schema without an entity-to-entity relation', () => {
  const records: GraphRecord[] = [moduleRecord('m'), entity('a'),
    { ...base, id: 'type', name: 'Type', kind: 'definition', moduleId: 'm', definitionKind: 'type',
      subjectTypes: [], objectTypes: [] },
    { ...base, id: 'r', kind: 'rule', moduleId: 'm', name: 'Rule', requirement: 'Check', strength: 'default',
      exception: '', unconditional: false, condition: { kind: 'not', condition: { kind: 'assertion', subjectId: 'a' } },
      effect: { kind: 'note' } },
  ];
  expect(project(records).nodes.map(n => n.id)).toEqual(['a', 'r']);
  const expanded = project(records, 'm', true);
  expect(expanded).toMatchObject({ mode: 'mindmap', rootId: 'a', schemaCount: 1 });
  expect(expanded.nodes.map(n => n.id)).toEqual(['a', 'r', 'type']);
  expect(expanded.edges.map(e => [e.from, e.to])).toEqual([['r', 'a'], ['a', 'type']]);
  verifyPositions(expanded);
});

it('fits 60 disconnected modules and a cyclic group deterministically', () => {
  const data = Array.from({ length: 63 }, (_, i) => moduleRecord(String(i)));
  data.push(ref('a', '0', '1'), ref('b', '1', '2'), ref('c', '2', '0'));
  expect(verifyPositions(project(data, ''))).toEqual(verifyPositions(project(data.reverse(), '')));
});

it('bounds a large graph and emits no dangling edges', () => {
  const model = project([moduleRecord('m'), ...Array.from({ length: 520 }, (_, i) => entity(String(i))),
    edge('link', '0', '519')]);
  expect(model.totalNodes).toBe(520);
  expect(model.hiddenCount).toBe(400);
  expect(model.nodes).toHaveLength(120);
  expect(model.nodes.map(n => n.id)).toEqual(expect.arrayContaining(['0', '519']));
  expect(model.edges.map(e => e.id)).toEqual(['link']);
  verifyPositions(model);
});

it('separates reciprocal and parallel curves, including self loops', () => {
  const a = { x: 0, y: 0, w: 160, h: 80 };
  const b = { ...a, x: 350 };
  const edges = [bezierEdge(a, b), bezierEdge(b, a, 1), bezierEdge(a, b, 2), bezierEdge(a, a)];
  expect(new Set(edges.map(e => e.mid.y)).size).toBe(4);
  expect(edges.every(e => !e.d.includes('NaN'))).toBe(true);
});

it('uses the local calendar day for the default query date', () => {
  const now = new Date();
  expect(today()).toBe([now.getFullYear(), now.getMonth() + 1, now.getDate()]
    .map(n => String(n).padStart(2, '0')).join('-'));
});
