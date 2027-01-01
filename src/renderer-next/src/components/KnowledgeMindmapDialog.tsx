import { MINDMAP_ARCHIVE_MAX_NODES } from '../../../shared/mindmap-view';
import { useEffect, useMemo, useReducer, useRef, useState } from 'react';
import { deleteMindmap, exportMindmap, exportMindmapPdf, listMindmaps, loadMindmap,
  mindmapArchiveKey, mindmapMarkdown, mindmapReducer, mindmapSvg, popoutMindmap, saveMindmap,
  type MindmapState } from '../api/kbMindmap';
import type { KbLibraryScope } from '../api/kbCommon';
import type { MindNode } from '../api/kbWorkflows';
import type { useI18n } from '../i18n';
import { SharedButton, SharedField } from './SharedFormControls';
import { SharedEmptyState, SharedSegments, SharedTabs } from './SharedPageParts';

type T = ReturnType<typeof useI18n>['t'];
type Archive = { key: string; savedAt: number };

function nodeCount(node: MindNode): number {
  return node.children.reduce((count, child) => count + nodeCount(child), 1);
}

export function folded(root: MindNode) {
  return Object.fromEntries(root.children.map((child, i) => ['root:' + i, !!child.children.length]));
}

function initialMindmapState(root: MindNode): MindmapState {
  return { root, loadedRoot: null, dirty: true, view: 'graph', layout: 'mind', collapsed: folded(root),
    selected: 'root', zoom: 1, pan: { x: 0, y: 0 }, status: '' };
}

function OutlineBranch({ node, path, t, collapsed, editing, selected, dispatch }: {
  node: MindNode; path: string; t: T; collapsed: Record<string, boolean>; editing: boolean; selected: string;
  dispatch: React.Dispatch<import('../api/kbMindmap').MindmapAction>;
}) {
  const key = collapsed[path];
  const childCount = node.children.reduce((total, child) => total + 1 + child.children.reduce((sum, leaf) => sum + 1 + leaf.children.length, 0), 0);
  return <li data-kb-mindmap-outline-node={path}>
    <div className="kb-mindmap-row">
      {node.children.length > 0 && <SharedButton iconOnly icon={key ? 'chevron-right' : 'chevron-down'} size="sm" role="ghost"
        label={key ? t('rendererNext.kb.mindmapExpand', '展开') : t('rendererNext.kb.mindmapCollapse', '折叠')}
        attrs={{ 'data-kb-mindmap-collapse': path }} onClick={() => dispatch({ type: 'toggle-collapse', path })} />}
      <SharedButton role={selected === path ? 'primary' : 'ghost'} size="sm" label={node.label}
        attrs={{ 'data-kb-mindmap-select': path }} onClick={() => dispatch({ type: 'select', path })} />
      {key && childCount > 0 && <small>{childCount}</small>}
      {node.source && <small> · {node.source}</small>}
    </div>
    {selected === path && editing && <SharedField id={'kb-mindmap-label-' + path} value={node.label}
      ariaLabel={t('rendererNext.kb.mindmapLabel', '节点名称')} onChange={value => dispatch({ type: 'edit-label', path, label: value })} />}
    {!key && node.children.length > 0 && <ul>{node.children.map((child, index) =>
      <OutlineBranch key={path + ':' + index} node={child} path={path + ':' + index} t={t} collapsed={collapsed}
        editing={editing} selected={selected} dispatch={dispatch} />)}</ul>}
  </li>;
}

export function KnowledgeMindmapDialog({ t, scope, focusedDoc, root, onDirty, onSource, onClose }: {
  t: T; scope: KbLibraryScope; focusedDoc?: string; root: MindNode;
  onDirty: (dirty: boolean) => void; onSource: (path: string) => void; onClose: () => void;
}) {
  const [state, dispatch] = useReducer(mindmapReducer, root, initialMindmapState);
  const [undo, setUndo] = useState<MindNode[]>([]);
  const [focus, setFocus] = useState(false);
  const branch = state.selected.split(':')[1];
  const [query, setQuery] = useState('');
  const [archives, setArchives] = useState<Archive[]>([]);
  const [editing, setEditing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const canvas = useRef<HTMLDivElement>(null);
  const drag = useRef<{ x: number; y: number; panX: number; panY: number } | null>(null);
  const edited = useRef(false);
  const archiveRequest = useRef(0);
  const archiveKey = mindmapArchiveKey(scope, focusedDoc);
  const selectedNode = useMemo(() => {
    let current: MindNode | null = state.root, path = 'root';
    if (state.selected === path) return current;
    for (const segment of state.selected.split(':').slice(1)) {
      current = current?.children[Number(segment)] ?? null;
      path += ':' + segment;
    }
    return current ?? null;
  }, [state.root, state.selected]);
  const nodes = useMemo(() => state.root ? nodeCount(state.root) : 0, [state.root]);
  const previewOnly = nodes > MINDMAP_ARCHIVE_MAX_NODES;
  const dirty = state.dirty && !previewOnly;
  useEffect(() => onDirty(dirty), [onDirty, dirty]);
  useEffect(() => {
    if (previewOnly) return;
    const token = ++archiveRequest.current;
    listMindmaps().then(async rows => {
        if (archiveRequest.current !== token) return;
        setArchives(rows.filter(item => item.key === archiveKey));
        if (focusedDoc?.startsWith('conversation-') && rows.some(item => item.key === archiveKey)) {
          const loaded = await loadMindmap(archiveKey);
          if (loaded && archiveRequest.current === token && !edited.current) {
            dispatch({type: 'load-root', root: loaded});
            dispatch({type: 'fold', collapsed: folded(loaded)});
          }
        }
      })
      .catch(() => { if (archiveRequest.current === token) setError(t('rendererNext.kb.mindmapArchivesFailed', '脑图存档读取失败')); });
  }, [previewOnly]);
  const change = (action: import('../api/kbMindmap').MindmapAction) => {
    if (action.type === 'edit-label' && state.root) {
      if (busy) return;
      edited.current = true;
      const previous = state.root;
      setUndo(stack => [...stack.slice(-39), previous]);
    }
    dispatch(action);
  };
  const save = async () => {
    if (!state.root) return;
    setBusy(true); setError('');
    try {
      const token = ++archiveRequest.current;
      await saveMindmap({ key: archiveKey, root: state.root });
      const stored = await loadMindmap(archiveKey);
      if (!stored || JSON.stringify(stored) !== JSON.stringify(state.root)) throw new Error('archive mismatch');
      dispatch({ type: 'saved', root: state.root });
      const rows = await listMindmaps();
      if (archiveRequest.current === token) setArchives(rows.filter(item => item.key === archiveKey));
      dispatch({ type: 'status', status: t('rendererNext.kb.mindmapSaved', '脑图已保存') });
    } catch { setError(t('rendererNext.kb.mindmapSaveFailed', '脑图保存失败')); } finally { setBusy(false); }
  };
  const openArchive = async (key: string) => {
    setBusy(true); setError('');
    try {
      const loaded = await loadMindmap(key);
      if (!loaded) setError(t('rendererNext.kb.mindmapMissing', '脑图存档不存在'));
      else dispatch({ type: 'load-root', root: loaded });
    } catch { setError(t('rendererNext.kb.mindmapArchivesFailed', '脑图存档读取失败')); } finally { setBusy(false); }
  };
  const removeArchive = async () => {
    setBusy(true); setError('');
    try {
      const token = ++archiveRequest.current;
      const deleted = await deleteMindmap(archiveKey);
      const remaining = await listMindmaps();
      if (state.loadedRoot?.label === state.root?.label && state.dirty === false) dispatch({ type: 'set-root', root });
      if (archiveRequest.current === token) setArchives(remaining.filter(item => item.key === archiveKey));
      dispatch({ type: 'status', status: deleted
        ? t('rendererNext.kb.mindmapDeleted', '脑图存档已删除')
        : t('rendererNext.kb.mindmapMissing', '脑图存档不存在') });
    } catch { setError(t('rendererNext.kb.mindmapDeleteFailed', '脑图存档删除失败')); } finally { setBusy(false); }
  };
  const markdown = state.root ? mindmapMarkdown(state.root) : '';
  const standaloneHtml = () => `<html><meta charset="utf-8"><style>body{margin:0;display:grid;place-items:center;background:#fff;color:#111;font-family:system-ui}svg{max-width:100vw;max-height:100vh;color:#111}</style>${mindmapSvg(state.root!, state.layout, state.collapsed)}</html>`;
  const download = async (kind: 'png' | 'svg' | 'markdown') => {
    if (!state.root) return;
    setBusy(true); setError('');
    try {
      await exportMindmap(state.root, state.layout, kind);
    } catch { setError(t('rendererNext.kb.exportFailed', '导出失败')); } finally { setBusy(false); }
  };
  const pdfOrPopout = async (kind: 'pdf' | 'popout') => {
    if (!state.root) return;
    setBusy(true); setError('');
    try {
      if (kind === 'pdf') {
        const result = await exportMindmapPdf(standaloneHtml());
        if (!result.ok && !result.canceled) setError(t('rendererNext.kb.exportFailed', '导出失败'));
      } else await popoutMindmap(standaloneHtml());
    } catch { setError(t('rendererNext.kb.exportFailed', '导出失败')); } finally { setBusy(false); }
  };
  const copyOutline = async () => {
    try { await navigator.clipboard.writeText(markdown); }
    catch { setError(t('rendererNext.kb.copyFailed', '复制失败')); }
  };
  const fit = () => {
    dispatch({type:'center'});
    dispatch({type:'set-zoom', zoom:1});
  };
  useEffect(() => {
    for (const el of canvas.current?.querySelectorAll('[data-mindmap-node]') ?? []) {
      const match = query && el.querySelector('title')?.textContent?.toLowerCase().includes(query.toLowerCase());
      el.classList.toggle('dimmed', !!(focus && branch && el.getAttribute('data-mindmap-node')?.includes(':')
        && el.getAttribute('data-mindmap-node')?.split(':')[1] !== branch));
      el.classList.toggle('highlight', !!match || el.getAttribute('data-mindmap-node') === state.selected);
    }
  });
  return <section data-kb-mindmap-result-card><div data-kb-mindmap-editor className="kb-mindmap-editor">
    {previewOnly && <p role="status" data-kb-mindmap-preview>{t('libraryBot.mapPreview', undefined, {
      count: nodes, limit: MINDMAP_ARCHIVE_MAX_NODES,
    })}</p>}
    <div className="kb-mindmap-tools">
      <SharedTabs label={t('rendererNext.kb.mindmapView', '视图')} value={state.view} onChange={view => dispatch({ type: 'set-view', view })}
        items={[{ value: 'graph', label: t('rendererNext.kb.mindmapGraph', '图形') }, { value: 'outline', label: t('rendererNext.kb.mindmapOutline', '大纲') }]} />
      <SharedSegments label={t('rendererNext.kb.mindmapLayout', '布局')} value={state.layout}
        onChange={layout => dispatch({ type: 'set-layout', layout })}
        items={[{ value: 'mind', label: t('rendererNext.kb.mindmapMind', '思维导图') }, { value: 'org', label: t('rendererNext.kb.mindmapOrg', '组织结构') }]} />
      <SharedButton role="ghost" size="sm" label={t('kb.workbench.mm_expand_all_tip')}
        onClick={() => dispatch({type:'fold', collapsed:{}})} />
      <SharedButton role="ghost" size="sm" label={t('kb.workbench.mm_collapse_all_tip')}
        onClick={() => state.root && dispatch({type:'fold', collapsed:folded(state.root)})} />
      <SharedButton role="ghost" size="sm" disabled={!undo.length || busy} label={t('kb.workbench.mm_undo')}
        onClick={() => { dispatch({type:'set-root', root:undo[undo.length-1]}); setUndo(stack => stack.slice(0,-1)); }} />
      <SharedButton role={focus ? 'primary' : 'ghost'} size="sm" label={t('kb.workbench.mm_focus')}
        onClick={() => setFocus(value => !value)} />
      <SharedField id="study-search" type="search" placeholder={t('kb.workbench.mm_search')} value={query}
        onChange={value => { setQuery(value); if (value) dispatch({type:'fold', collapsed:{}}); }} />
      {dirty && <strong role="status" data-kb-mindmap-dirty>{t('rendererNext.kb.unsaved', '未保存')}</strong>}
      {state.status && <span role="status">{state.status}</span>}
    </div>
    {state.view === 'graph' ? <div ref={canvas} className="kb-mindmap-canvas" data-kb-mindmap-canvas
      tabIndex={0} aria-label={t('rendererNext.kb.mindmapCanvas', '脑图画布')}
      onWheel={event => dispatch({type:'zoom',delta:event.deltaY < 0 ? .1 : -.1})}
      onPointerCancel={() => { drag.current = null; }}
      onPointerDown={event => { if ((event.target as Element).closest('[data-mindmap-node]')) return; drag.current = { x: event.clientX, y: event.clientY, panX: state.pan.x, panY: state.pan.y }; event.currentTarget.setPointerCapture(event.pointerId); }}
      onPointerMove={event => { if (!drag.current) return; dispatch({ type: 'pan', pan: { x: drag.current.panX + event.clientX - drag.current.x, y: drag.current.panY + event.clientY - drag.current.y } }); }}
      onPointerUp={() => { drag.current = null; }}>
      {state.root && <div style={{ transform: `translate(${state.pan.x}px, ${state.pan.y}px) scale(${state.zoom})` }}
        dangerouslySetInnerHTML={{ __html: mindmapSvg(state.root, state.layout, state.collapsed) }}
        onDoubleClick={event => { if ((event.target as Element).closest('[data-mindmap-node]')) setEditing(true); }}
        onClick={event => {
          const fold = (event.target as Element).closest('[data-fold]')?.getAttribute('data-fold');
          if (fold) { dispatch({type:'toggle-collapse',path:fold}); return; }
          const node = (event.target as Element).closest('[data-mindmap-node]');
          if (node) dispatch({ type: 'select', path: node.getAttribute('data-mindmap-node') || 'root' });
        }} />}
    </div> : state.root && <ul className="kb-mindmap-outline" data-kb-mindmap-outline>
      <OutlineBranch node={state.root} path="root" t={t} collapsed={state.collapsed} editing={editing}
        selected={state.selected} dispatch={change} />
    </ul>}
    <div className="kb-mindmap-tools">
      <small>{Math.round(state.zoom * 100)}%</small>
      <SharedButton iconOnly icon={state.collapsed[state.selected] ? 'chevron-right' : 'chevron-down'} role="ghost" size="sm"
        label={state.collapsed[state.selected] ? t('rendererNext.kb.mindmapExpand', '展开') : t('rendererNext.kb.mindmapCollapse', '折叠')}
        attrs={{ 'data-kb-mindmap-collapse': state.selected }} onClick={() => dispatch({ type: 'toggle-collapse', path: state.selected })} />
      <SharedButton iconOnly icon="zoom-in" role="ghost" size="sm" label={t('rendererNext.kb.zoomIn', '放大')}
        attrs={{ 'data-kb-mindmap-zoom-in': true }} onClick={() => dispatch({ type: 'zoom', delta: 0.2 })} />
      <SharedButton iconOnly icon="zoom-out" role="ghost" size="sm" label={t('rendererNext.kb.zoomOut', '缩小')}
        attrs={{ 'data-kb-mindmap-zoom-out': true }} onClick={() => dispatch({ type: 'zoom', delta: -0.2 })} />
      <SharedButton role="ghost" size="sm" label={t('rendererNext.kb.fitWindow', '适应窗口')} onClick={fit} />
      <SharedButton role="ghost" size="sm" label={t('rendererNext.kb.centerRoot', '居中根节点')} onClick={() => dispatch({ type: 'center' })} />
      <SharedButton role={editing ? 'primary' : 'ghost'} size="sm" label={editing ? t('rendererNext.kb.preview', '预览') : t('rendererNext.kb.edit', '编辑')}
        disabled={previewOnly} onClick={() => setEditing(value => !value)} />
    </div>
    {!editing && selectedNode && <small>{selectedNode.label}</small>}
    {editing && selectedNode && <SharedField id="kb-mindmap-selected-label" value={selectedNode.label}
      ariaLabel={t('rendererNext.kb.mindmapLabel', '节点名称')} attrs={{ 'data-kb-mindmap-editor-input': true }}
      onChange={value => change({ type: 'edit-label', path: state.selected, label: value })} />}
    {!previewOnly && <details data-kb-mindmap-archives>
      <summary>{t('rendererNext.kb.mindmapArchives', '脑图存档')}</summary>
      {!archives.length && <SharedEmptyState title={t('rendererNext.kb.mindmapNoArchives', '还没有保存的脑图')} />}
      <ul>{archives.map(item => <li key={item.key}>
        <SharedButton role={item.key === archiveKey ? 'primary' : 'ghost'} size="sm" label={item.key === archiveKey ? root.label : item.key}
          onClick={() => void openArchive(item.key)} />
        <small>{new Date(item.savedAt).toLocaleString()}</small>
      </li>)}</ul>
    </details>}
    {state.root?.source && <SharedButton role="ghost" size="sm" label={state.root.source}
      onClick={() => onSource(state.root!.source!)} />}
    <div className="kb-mindmap-tools">
      <SharedButton role="primary" size="sm" label={t('common.save', '保存')} attrs={{ 'data-kb-mindmap-save': true }}
        disabled={busy || previewOnly} onClick={() => void save()} />
      <SharedButton role="danger" size="sm" label={t('rendererNext.kb.deleteArchive', '删除存档')} disabled={busy || !archives.length}
        attrs={{ 'data-kb-mindmap-delete': true }} onClick={() => void removeArchive()} />
      <SharedButton role="ghost" size="sm" label={t('rendererNext.kb.popout', '独立窗口')} onClick={() => void pdfOrPopout('popout')} />
      <SharedButton role="ghost" size="sm" label={t('rendererNext.kb.exportPng', '导出 PNG')} disabled={previewOnly} onClick={() => void download('png')} />
      <SharedButton role="ghost" size="sm" label={t('rendererNext.kb.exportSvg', '导出 SVG')} disabled={previewOnly} onClick={() => void download('svg')} />
      <SharedButton role="ghost" size="sm" label={t('rendererNext.kb.exportPdf', '导出 PDF')} onClick={() => void pdfOrPopout('pdf')} />
      <SharedButton role="ghost" size="sm" label={t('rendererNext.kb.exportMarkdown', '导出 Markdown')} disabled={previewOnly} onClick={() => void download('markdown')} />
      <SharedButton role="ghost" size="sm" label={t('rendererNext.kb.copyOutline', '复制大纲')} onClick={() => void copyOutline()} />
      <SharedButton role="ghost" size="sm" label={t('common.close', '关闭')} attrs={{ 'data-kb-workflow-close': true }} onClick={onClose} />
    </div>
    {error && <p role="alert">{error}</p>}
  </div></section>;
}
