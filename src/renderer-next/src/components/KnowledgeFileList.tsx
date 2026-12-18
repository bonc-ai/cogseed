import type { KbNode, KbStatusFile } from '../api/kb';
import type { useI18n } from '../i18n';
import { Icon } from './Icon';
import { Checkbox, SharedButton } from './SharedFormControls';

type T = ReturnType<typeof useI18n>['t'];
export type SortBy = 'name' | 'updated' | 'size' | 'type';
const byName = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });
const extension = (node: KbNode) => node.type === 'file' ? node.name.split('.').at(-1)?.toUpperCase() || '' : '';

export function listEntries(nodes: KbNode[], search: string, sort: SortBy, filesOnly = false): KbNode[] {
  const query = search.trim().normalize().toLocaleLowerCase();
  const rows: KbNode[] = [];
  const visit = (items: KbNode[]) => {
    for (const node of items) {
      if ((!filesOnly || node.type === 'file') && (!query || node.name.normalize().toLocaleLowerCase().includes(query))) rows.push(node);
      if ((filesOnly || query) && node.children) visit(node.children);
    }
  };
  visit(nodes);
  return rows.sort((a, b) => {
    if (a.type !== b.type) return a.type === 'dir' ? -1 : 1;
    const compare = sort === 'updated' ? (b.mtime ?? 0) - (a.mtime ?? 0)
      : sort === 'size' ? (b.bytes ?? 0) - (a.bytes ?? 0)
      : sort === 'type' ? byName.compare(extension(a), extension(b)) : 0;
    return compare || byName.compare(a.name, b.name);
  });
}

export function KnowledgeFileList({ t, entries, status, statusLabel, checked, onCheck, currentPath, viewerPath,
  busy, retrying, onRetry, readOnly, onOpen, onAction }: {
  t: T; entries: KbNode[]; status: Map<string, KbStatusFile>;
  statusLabel: (file?: KbStatusFile) => { label: string; tone: string };
  checked: string[]; onCheck: (paths: string[]) => void; currentPath: string; viewerPath?: string;
  busy: boolean; retrying: string; onRetry: (path: string) => void;
  readOnly: (node: KbNode) => boolean; onOpen: (node: KbNode) => void;
  onAction: (kind: 'rename' | 'delete', node: KbNode) => void;
}) {
  const date = new Intl.DateTimeFormat(document.documentElement.lang, { month: 'short', day: 'numeric' });
  return entries.map((node, index) => {
    const folder = node.type === 'dir';
    const file = status.get(node.path);
    const label = statusLabel(file);
    const ext = extension(node);
    const selected = checked.includes(node.path);
    const parent = node.path.split('/').slice(0, -1).join('/');
    const nested = parent !== currentPath;
    const retry = !folder && (label.tone === 'failed' || label.tone === 'none');
    const sharedSource = readOnly(node);
    return <div className={`kb-row${folder ? ' is-dir' : ''}${selected || node.path === viewerPath ? ' is-active' : ''}`}
      key={node.path}>
      {!folder && <span data-kb-choice={node.path}><Checkbox id={'kb-select-' + index} value={selected}
        disabled={label.tone !== 'ready' || (checked.length >= 10 && !selected)}
        label={t('rendererNext.kb.selectForMap', '选择「{name}」生成脑图', { name: node.name })}
        onChange={include => onCheck(include ? [...checked, node.path] : checked.filter(path => path !== node.path))} /></span>}
      <div className="kb-entry">
        <SharedButton className="kb-row-open" role="ghost" label={node.name} icon={folder ? 'folder' : undefined}
          attrs={{ [folder ? 'data-kb-dir-path' : 'data-kb-file-path']: node.path, title: node.path }}
          onClick={() => onOpen(node)} />
        {nested && <small title={parent}>{parent}</small>}
      </div>
      {!folder && <>
        <span className="kb-extension" data-type={ext}>{ext}</span>
        <span className="kb-date">{node.mtime ? date.format(node.mtime * 1000) : ''}</span>
        <span className={'kb-file-status is-' + label.tone} data-kb-file-status={node.path} title={file?.error}>
          {label.tone === 'ready' && <Icon name="check" />}{label.label}
        </span>
        {retry && <SharedButton iconOnly icon="refresh" disabled={!!retrying}
          label={t('project.files.reprocess', '重新处理')} attrs={{ 'data-kb-reprocess': node.path }}
          onClick={() => onRetry(node.path)} />}
      </>}
      {!sharedSource && <span className="kb-row-actions">
        <SharedButton iconOnly icon="edit-pencil" label={t('rendererNext.kb.rename', '重命名') + ' · ' + node.name}
          attrs={{ 'data-kb-rename': node.path }} disabled={busy} onClick={() => onAction('rename', node)} />
        <SharedButton iconOnly icon="trash" label={t('rendererNext.kb.delete', '删除') + ' · ' + node.name}
          attrs={{ 'data-kb-delete': node.path }} disabled={busy} onClick={() => onAction('delete', node)} />
      </span>}
    </div>;
  });
}
