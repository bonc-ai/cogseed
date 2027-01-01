import { describe, it, expect } from 'vitest';
import { createElement } from '../../src/renderer-next/node_modules/react';
import { renderToStaticMarkup } from '../../src/renderer-next/node_modules/react-dom/server';
import { KnowledgeMindmapDialog } from '../../src/renderer-next/src/components/KnowledgeMindmapDialog';
import { mindmapArchiveKey, mindmapMarkdown, mindmapNodes, mindmapReducer,
  mindmapSvg, MAX_MINDMAP_ZOOM, MIN_MINDMAP_ZOOM,
  type MindmapState } from '../../src/renderer-next/src/api/kbMindmap';
import type { MindNode } from '../../src/renderer-next/src/api/kbWorkflows';

const root: MindNode = { label: 'Root', children: [
  { label: 'A', source: 'a.md', children: [{ label: 'A1', children: [] }] },
  { label: 'B', children: [] },
] };
const state: MindmapState = {
  root, loadedRoot: root, dirty: false, view: 'graph', layout: 'mind',
  collapsed: {}, selected: 'root', zoom: 1, pan: { x: 0, y: 0 }, status: '',
};

describe('mindmap editor state', () => {
  it('switches graph and outline layouts and computes separate coordinates', () => {
    expect(mindmapReducer(state, { type: 'set-view', view: 'outline' }).view).toBe('outline');
    const mind = mindmapNodes(root, 'mind', {});
    const org = mindmapNodes(root, 'org', {});
    expect(mind.map(node => node.node.label)).toEqual(['Root', 'A', 'A1', 'B']);
    expect(mind.find(node => node.node.label === 'A1')?.level).toBe(2);
    expect(org.map(node => node.level)).toEqual([0, 1, 2, 1]);
  });

  it('clamps zoom and supports fit and center', () => {
    expect(mindmapReducer(state, { type: 'zoom', delta: -2 }).zoom).toBe(MIN_MINDMAP_ZOOM);
    expect(mindmapReducer(state, { type: 'zoom', delta: 5 }).zoom).toBe(MAX_MINDMAP_ZOOM);
    const fitted = mindmapReducer(state, { type: 'fit', size: { width: 900, height: 600 } });
    expect(fitted.zoom).toBeGreaterThanOrEqual(MIN_MINDMAP_ZOOM);
    expect(fitted.pan.x).toBeLessThan(0);
    expect(mindmapReducer(fitted, { type: 'center' }).pan).toEqual({ x: 0, y: 0 });
  });

  it('collapses branches and marks labels dirty', () => {
    const collapsed = mindmapReducer(state, { type: 'toggle-collapse', path: 'root:0' });
    expect(mindmapNodes(collapsed.root!, collapsed.layout, collapsed.collapsed).map(node => node.node.label)).toEqual(['Root', 'A', 'B']);
    const edited = mindmapReducer(collapsed, { type: 'edit-label', path: 'root:1', label: 'Changed' });
    expect(edited.dirty).toBe(true);
    expect(edited.root?.children[1].label).toBe('Changed');
    const saved = mindmapReducer(edited, { type: 'saved', root: edited.root! });
    expect(saved.dirty).toBe(false);
    expect(saved.loadedRoot?.children[1].label).toBe('Changed');
  });

  it('prefixes archive keys with library scope and exports deterministic outlines/SVG', () => {
    expect(mindmapArchiveKey({ kind: 'workspace', spaceId: 'space-a', dir: '' })).toBe('workspace:space-a|dir:root');
    expect(mindmapArchiveKey({ kind: 'personal', spaceId: null, dir: 'notes' })).toBe('personal|dir:notes');
    expect(mindmapArchiveKey({ kind: 'personal', spaceId: null, dir: 'notes' }, 'notes/a.md')).toBe('personal|doc:notes/a.md');
    expect(mindmapArchiveKey({ kind: 'workspace', spaceId: 'space-a', dir: '' }, 'notes/a.md')).toBe('workspace:space-a|doc:notes/a.md');
    expect(mindmapArchiveKey({ kind: 'external', spaceId: null, dir: 'external' })).toBe('external|dir:external');
    expect(mindmapMarkdown(root)).toContain('## A');
    expect(mindmapSvg(root, 'mind', {})).toContain('data-mindmap-node="root:0:0"');
  });
});


describe('mindmap dock container', () => {
  it('renders graph tools and export affordances without a modal shell', () => {
    const mindRoot: MindNode = { label: 'Root', children: [{ label: 'A', source: 'a.md', children: [] }] };
    const html = renderToStaticMarkup(createElement(KnowledgeMindmapDialog, {
      t: (key: string, fallback?: string) => fallback || key,
      scope: { kind: 'personal', spaceId: null, dir: 'notes' }, focusedDoc: 'notes/a.md',
      root: mindRoot, onDirty: () => {}, onSource: () => {}, onClose: () => {},
    }));
    expect(html).toContain('data-kb-mindmap-editor');
    expect(html).toContain('data-kb-mindmap-result-card');
    expect(html).toContain('data-mindmap-node="root:0"');
    expect(html).toContain('导出 Markdown');
    expect(html).not.toContain('role="dialog"');
  });
});

it('places branches on opposite sides and connects absolute child positions', () => {
  const [center, left, leaf, right] = mindmapNodes(root,'mind',{});
  expect(left.x * right.x).toBeLessThan(0);
  expect(leaf.x).toBeGreaterThan(left.x);
  expect(mindmapSvg(root,'mind')).toContain('M' + center.x + ' ' + center.y + ' C');
  expect(mindmapNodes(root,'org',{})[2].y).toBeGreaterThan(96);
  expect(mindmapSvg({...root,label:'<script>'},'mind')).not.toContain('<script>');
});
