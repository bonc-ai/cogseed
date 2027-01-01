import { useState } from 'react';
import type { KbNode, KbStatusFile } from '../api/kb';
import type { useI18n } from '../i18n';
import { hasDroppedFiles, leftDropBoundary, readDroppedFiles } from '../utils/fileDrop';
import { Icon } from './Icon';
import { Checkbox, SharedButton } from './SharedFormControls';

type T = ReturnType<typeof useI18n>['t'];
export type SortBy = 'name' | 'updated' | 'size' | 'type';
const byName = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });
const extension = (node: KbNode) => node.type === 'file' ? node.name.split('.').at(-1)?.toUpperCase() || '' : '';

const countFiles = (node: KbNode): number => (node.children ?? []).reduce((total, child) => total
  + (child.type === 'file' ? 1 : countFiles(child)), 0);

const compareNodes = (a: KbNode, b: KbNode, sort: SortBy) => {
  if (a.type !== b.type) return a.type === 'dir' ? -1 : 1;
  const compare = sort === 'updated' ? (b.mtime ?? 0) - (a.mtime ?? 0)
    : sort === 'size' ? (b.bytes ?? 0) - (a.bytes ?? 0)
      : sort === 'type' ? byName.compare(extension(a), extension(b)) : 0;
  return compare || byName.compare(a.name, b.name);
};

/** Flattens the tree for rendering. Search stays recursive; folders otherwise expand in place. */
export function listEntries(nodes: KbNode[], search: string, sort: SortBy, filesOnly = false,
  expandedDirectories?: ReadonlySet<string>): KbNode[] {
  const query = search.trim().normalize().toLocaleLowerCase();
  const matches = (node: KbNode) => !query || node.name.normalize().toLocaleLowerCase().includes(query);
  const rows: KbNode[] = [];
  const visit = (items: KbNode[]) => {
    for (const node of [...items].sort((a, b) => compareNodes(a, b, sort))) {
      if ((!filesOnly || node.type === 'file') && matches(node)) rows.push(node);
      const recursive = Boolean(query) || filesOnly
        || (node.type === 'dir' && expandedDirectories?.has(node.path));
      if (node.children && recursive) visit(node.children);
    }
  };
  visit(nodes);
  return rows;
}

export function KnowledgeFileList({ t, entries, status, statusLabel, checked, batchChecked, onBatchCheck,
  currentPath, viewerPath, busy, retrying, onRetry, readOnly, onOpen, onToggleDirectory, expandedDirectories,
  onGenerateMindmap, onContextMenu, onDropFiles }: {
  t: T; entries: KbNode[]; status: Map<string, KbStatusFile>;
  statusLabel: (file?: KbStatusFile) => { label: string; tone: string };
  checked: string[]; onCheck?: (paths: string[]) => void;
  batchChecked: string[]; onBatchCheck: (paths: string[], type: KbNode['type']) => void;
  currentPath: string; viewerPath?: string;
  busy: boolean; retrying: string; onRetry: (path: string) => void;
  readOnly: (node: KbNode) => boolean; onOpen: (node: KbNode) => void;
  onToggleDirectory: (node: KbNode) => void;
  expandedDirectories: ReadonlySet<string>;
  onGenerateMindmap: (path: string) => void;
  onContextMenu?: (node: KbNode, event: React.MouseEvent<HTMLElement>) => void;
  onDropFiles?: (files: readonly File[], targetDirectory: string) => void;
}) {
  const [dropDir, setDropDir] = useState<string | null>(null);
  const date = new Intl.DateTimeFormat(document.documentElement.lang, { month: 'short', day: 'numeric' });
  const sizes = ['byte', 'kilobyte', 'megabyte', 'gigabyte'].map(unit =>
    new Intl.NumberFormat(document.documentElement.lang, { style: 'unit', unit, maximumFractionDigits: 1 }));
  function formatSize(bytes: number | undefined) {
    if (bytes == null) return '—';
    let index = 0;
    while (bytes >= 1024 && index < sizes.length - 1) { bytes /= 1024; index++; }
    return sizes[index].format(bytes);
  }
  return entries.map((node, index) => {
    const folder = node.type === 'dir';
    const file = status.get(node.path);
    const label = statusLabel(file);
    const ext = extension(node);
    const selected = checked.includes(node.path);
    const batchSelected = batchChecked.includes(node.path);
    const parent = node.path.split('/').slice(0, -1).join('/');
    const nested = parent !== currentPath;
    const depth = Math.max(0, node.path.split('/').length - 1 - (currentPath ? currentPath.split('/').length : 0));
    const expanded = expandedDirectories.has(node.path);
    const retry = !folder && (label.tone === 'failed' || label.tone === 'none');
    const mindMapReady = !folder && label.tone === 'ready';
    const sharedSource = readOnly(node);
    const droppableFolder = Boolean(folder && !sharedSource && !busy && onDropFiles);
    const dragOverFolder = droppableFolder && dropDir === node.path;
    return <div className={`kb-row${folder ? ' is-dir' : ''}${nested ? ' is-nested' : ''}${selected || node.path === viewerPath ? ' is-active' : ''}${dragOverFolder ? ' is-drag-over' : ''}`}
      key={node.path} data-kb-drop-dir={dragOverFolder ? node.path : undefined}
      style={{ paddingInlineStart: nested ? 8 + Math.min(depth, 4) * 16 : undefined }}
      onContextMenu={event => onContextMenu?.(node, event)}
      onDragOver={droppableFolder ? event => {
        if (!hasDroppedFiles(event.dataTransfer)) return;
        event.preventDefault();
        event.dataTransfer.dropEffect = 'copy';
        if (dropDir !== node.path) setDropDir(node.path);
      } : undefined}
      onDragLeave={droppableFolder ? event => {
        if (leftDropBoundary(event.currentTarget, event.relatedTarget)) {
          setDropDir(current => current === node.path ? null : current);
        }
      } : undefined}
      onDrop={droppableFolder ? event => {
        if (!hasDroppedFiles(event.dataTransfer)) return;
        event.preventDefault();
        setDropDir(null);
        const files = readDroppedFiles(event.dataTransfer);
        if (files.length) onDropFiles?.(files, node.path);
      } : undefined}>
      <span data-kb-batch-choice={node.path} data-kb-choice={folder ? undefined : node.path}><Checkbox id={'kb-batch-' + index} value={batchSelected}
        disabled={busy}
        label={t('rendererNext.kb.batch.select', '选择「{name}」', { name: node.name })}
        onChange={include => onBatchCheck(include
          ? [...batchChecked, node.path]
          : batchChecked.filter(path => path !== node.path), node.type)} /></span>
      <div className="kb-entry">
        <SharedButton className="kb-row-open" role="ghost"
          label={node.name}
          icon={folder && node.children?.length ? expanded ? 'chevron-down' : 'chevron-right' : undefined}
          leading={folder ? <Icon name="folder" /> : undefined}
          attrs={{
            [folder ? 'data-kb-dir-path' : 'data-kb-file-path']: node.path,
            ...(folder ? {
              'data-kb-dir-toggle': node.path,
              'aria-expanded': String(expanded),
            } : {}),
            title: node.path,
          }}
          onClick={() => folder ? onToggleDirectory(node) : onOpen(node)} />
        {!folder && nested && <small title={parent}>{parent}</small>}
        {folder && <small className="kb-node-count">{t('kb.workbench.node_count', '{count} 项', { count: countFiles(node) })}</small>}
      </div>
      {!folder && <span className="kb-size">{formatSize(node.bytes)}</span>}
      <span className="kb-date">{node.mtime ? date.format(node.mtime * 1000) : '—'}</span>
      {!folder && <>
        <span className="kb-extension" data-type={ext}>{ext}</span>
        <span className={'kb-file-status is-' + label.tone} data-kb-file-status={node.path} title={file?.error}>
          {label.tone === 'ready' && <Icon name="check" />}{label.label}
        </span>
        <span className="kb-mindmap-entry">
          <SharedButton iconOnly icon="sparkles" role="ghost"
            disabled={!mindMapReady || busy}
            label={t('kb.workbench.file_gen_mindmap', '生成思维导图（S3）') + ' · ' + node.name}
            attrs={{ 'data-kb-mindmap-entry': node.path }}
            onClick={() => onGenerateMindmap(node.path)} />
        </span>
        {retry && <SharedButton iconOnly icon="refresh" disabled={!!retrying}
          label={t('project.files.reprocess', '重新处理')} attrs={{ 'data-kb-reprocess': node.path }}
          onClick={() => onRetry(node.path)} />}
      </>}
      {!sharedSource && <span className="kb-row-actions">
        <SharedButton iconOnly icon="more-horizontal" role="ghost" disabled={busy}
          label={t('rendererNext.kb.fileActions', '文件操作') + ' · ' + node.name}
          attrs={{ 'data-kb-more': node.path, 'aria-haspopup': 'menu' }}
          onClick={event => onContextMenu?.(node, event)} />
      </span>}
    </div>;
  });
}
