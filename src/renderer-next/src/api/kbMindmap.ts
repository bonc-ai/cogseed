import { z } from 'zod';
import { invokeContract } from './bridge';
import type { KbLibraryScope } from './kbCommon';
import type { MindNode } from './kbWorkflows';

export type MindmapViewMode = 'graph' | 'outline';
export type MindmapLayout = 'mind' | 'org';
export type MindmapPoint = { x: number; y: number };
export type MindmapState = {
  root: MindNode | null; loadedRoot: MindNode | null; dirty: boolean;
  view: MindmapViewMode; layout: MindmapLayout;
  collapsed: Record<string, boolean>; selected: string;
  zoom: number; pan: MindmapPoint; status: string;
};
export type MindmapAction =
  | { type: 'fold'; collapsed: Record<string, boolean> }
  | { type: 'set-root'; root: MindNode; status?: string }
  | { type: 'load-root'; root: MindNode | null }
  | { type: 'set-view'; view: MindmapViewMode }
  | { type: 'set-layout'; layout: MindmapLayout }
  | { type: 'toggle-collapse'; path: string }
  | { type: 'select'; path: string }
  | { type: 'edit-label'; path: string; label: string }
  | { type: 'zoom'; delta: number }
  | { type: 'set-zoom'; zoom: number }
  | { type: 'pan'; pan: MindmapPoint }
  | { type: 'fit'; size: { width: number; height: number } }
  | { type: 'center' }
  | { type: 'status'; status: string }
  | { type: 'saved'; root?: MindNode };

export const MIN_MINDMAP_ZOOM = 0.25;
export const MAX_MINDMAP_ZOOM = 3;
const nodeSchema: z.ZodType<MindNode> = z.lazy(() => z.object({
  label: z.string().min(1), source: z.string().optional(), children: z.array(nodeSchema),
}));
const listContract = z.object({ ok: z.literal(true), items: z.array(z.object({ key: z.string(), savedAt: z.number() })) });
const loadContract = z.object({ ok: z.boolean(), root: nodeSchema.nullable().optional() });
const success = z.object({ ok: z.literal(true) });
const popout = z.object({ ok: z.literal(true) });
const pdf = z.object({ ok: z.boolean(), canceled: z.boolean().optional(), filePath: z.string().optional() });

export function mindmapArchiveKey(scope: KbLibraryScope, focusedDoc?: string): string {
  const target = focusedDoc ? `doc:${focusedDoc}` : `dir:${scope.dir || 'root'}`;
  if (scope.kind === 'external') return `external|${target}`;
  if (scope.kind === 'workspace') {
    if (!scope.spaceId) throw new Error('workspace scope required');
    return `workspace:${scope.spaceId}|${target}`;
  }
  return `personal|${target}`;
}

function archivePayload(key: string) {
  if (key.length > 512 || key.includes('\0')) throw new Error('invalid mind map key');
  return { key };
}

export function saveMindmap(input: { key: string; root: MindNode }) {
  return invokeContract({ channel: 'kb.mindmap.save', result: success }, { ...archivePayload(input.key), root: input.root });
}
export function loadMindmap(key: string): Promise<MindNode | null> {
  return invokeContract({ channel: 'kb.mindmap.load', result: loadContract }, archivePayload(key))
    .then(result => result.ok ? result.root ?? null : null);
}
export function listMindmaps() {
  return invokeContract({ channel: 'kb.mindmap.list', result: listContract }, {}).then(result => result.items);
}
export function deleteMindmap(key: string) {
  return invokeContract({ channel: 'kb.mindmap.delete', result: z.object({ ok: z.literal(true), deleted: z.boolean() }) }, archivePayload(key))
    .then(result => result.deleted);
}
export function popoutMindmap(html: string) {
  return invokeContract({ channel: 'kb.mindmap.popout', result: popout }, { html });
}
export function exportMindmapPdf(html: string) {
  return invokeContract({ channel: 'kb.mindmap.exportPdf', result: pdf }, { html });
}

import { mindmapNodes, mindmapSvg } from '../../../shared/mindmap-view';
export { mindmapNodes, mindmapSvg, mindmapMarkdown } from '../../../shared/mindmap-view';

function updateNode(node: MindNode, path: string, label: string, currentPath = 'root'): MindNode {
  if (currentPath === path) return { ...node, label };
  return { ...node, children: node.children.map((child, index) => updateNode(child, path, label, currentPath + ':' + index)) };
}

export function mindmapReducer(state: MindmapState, action: MindmapAction): MindmapState {
  switch (action.type) {
    case 'fold': return { ...state, collapsed: action.collapsed, pan: { x: 0, y: 0 }, zoom: 1 };
    case 'set-root': return { ...state, root: action.root, loadedRoot: state.loadedRoot ?? action.root,
      status: action.status ?? state.status, dirty: true, selected: 'root' };
    case 'load-root': return { ...state, root: action.root, loadedRoot: action.root, dirty: false, collapsed: {}, selected: action.root ? 'root' : '' };
    case 'set-view': return { ...state, view: action.view };
    case 'set-layout': return { ...state, layout: action.layout };
    case 'toggle-collapse': return { ...state, collapsed: { ...state.collapsed, [action.path]: !state.collapsed[action.path] } };
    case 'select': return { ...state, selected: action.path };
    case 'edit-label': {
      if (!state.root || action.path === 'root') return { ...state, root: { ...state.root!, label: action.label }, dirty: true };
      return { ...state, root: updateNode(state.root, action.path, action.label), dirty: true };
    }
    case 'zoom': return { ...state, zoom: Math.min(MAX_MINDMAP_ZOOM, Math.max(MIN_MINDMAP_ZOOM, state.zoom + action.delta)) };
    case 'set-zoom': return { ...state, zoom: Math.min(MAX_MINDMAP_ZOOM, Math.max(MIN_MINDMAP_ZOOM, action.zoom)) };
    case 'pan': return { ...state, pan: action.pan };
    case 'fit': {
      if (!state.root) return state;
      const nodes = mindmapNodes(state.root, state.layout, state.collapsed);
      const minX = Math.min(...nodes.map(node => node.x - 100)), maxX = Math.max(...nodes.map(node => node.x + 100));
      const minY = Math.min(...nodes.map(node => node.y - 40)), maxY = Math.max(...nodes.map(node => node.y + 40));
      const zoom = Math.min(MAX_MINDMAP_ZOOM, Math.max(MIN_MINDMAP_ZOOM,
        Math.min(action.size.width / (maxX - minX || 1), action.size.height / (maxY - minY || 1))));
      return { ...state, zoom, pan: { x: -(minX + maxX) / 2, y: -(minY + maxY) / 2 } };
    }
    case 'center': return { ...state, pan: { x: 0, y: 0 } };
    case 'status': return { ...state, status: action.status };
    case 'saved': return { ...state, dirty: false, ...(action.root ? { loadedRoot: action.root } : {}) };
    default: return state;
  }
}

export async function exportMindmap(root: MindNode, layout: MindmapLayout, format: 'png'|'svg'|'markdown') {
  const png = format === 'png' ? await renderPng(mindmapSvg(root,layout)) : undefined;
  const result = await invokeContract({ channel: 'kb.mindmap.exportFile', result: pdf }, { root, layout, format, png });
  if (!result.ok && !result.canceled) throw new Error('export failed');
}

async function renderPng(svg: string) {
  const image = new Image();
  image.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
  await image.decode();
  const canvas = document.createElement('canvas');
  const source = svg.match(/width="(\d+)" height="(\d+)"/);
  const width = Number(source?.[1] || 1200), height = Number(source?.[2] || 800);
  const scale = Math.min(2, 8192 / Math.max(width, height), Math.sqrt(16000000 / (width * height)));
  canvas.width = Math.ceil(width * scale);
  canvas.height = Math.ceil(height * scale);
  const context = canvas.getContext('2d');
  if (!context) throw new Error('canvas unavailable');
  context.fillStyle = '#fff'; context.fillRect(0, 0, canvas.width, canvas.height);
  context.drawImage(image, 0, 0, canvas.width, canvas.height);
  const blob = await new Promise<Blob | null>(resolve => canvas.toBlob(resolve, 'image/png'));
  if (!blob) throw new Error('PNG encoding failed');
  return new Uint8Array(await blob.arrayBuffer());
}
