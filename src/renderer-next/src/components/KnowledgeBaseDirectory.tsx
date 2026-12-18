import { useLayoutEffect, useMemo, useState, type KeyboardEvent, type ReactNode } from 'react';
import type { KbNode } from '../api/kb';
import type { SpaceItem } from '../api/spaces';
import type { useI18n } from '../i18n';
import { SharedButton, SharedField } from './SharedFormControls';
import { Icon } from './Icon';

type T = ReturnType<typeof useI18n>['t'];
type TreeItem = { path: string; name: string; children: TreeItem[] };

function DirectoryTree({ nodes, current, label, query, onSelect }: {
  nodes: KbNode[]; current?: string; label: string; query: string; onSelect: (path: string) => void;
}) {
  const [opened, setOpened] = useState(new Set<string>());
  const [focused, setFocused] = useState<string>();
  const items = useMemo(() => {
    const collect = (entries: KbNode[]): TreeItem[] => entries.flatMap(node => {
      if (node.type !== 'dir') return [];
      const children = collect(node.children ?? []);
      if (query && !node.name.toLocaleLowerCase().includes(query) && !children.length) return [];
      return [{ path: node.path, name: node.name, children }];
    });
    return collect(nodes);
  }, [nodes, query]);

  // Navigation from a breadcrumb or file row must also reveal its ancestors.
  useLayoutEffect(() => {
    setFocused(current);
    if (!current?.includes('/')) return;
    const parts = current.split('/');
    setOpened(previous => {
      const next = new Set(previous);
      while (parts.length > 1) {
        parts.pop();
        next.add(parts.join('/'));
      }
      return next;
    });
  }, [current]);

  if (!items.length) return null;
  const expanded = (item: TreeItem) => !!item.children.length && (!!query || opened.has(item.path));
  const visible: TreeItem[] = [];
  function visit(branch: TreeItem[]) {
    for (const item of branch) {
      visible.push(item);
      if (expanded(item)) visit(item.children);
    }
  }
  visit(items);
  const tabStop = visible.find(item => item.path === focused) ?? visible.find(item => item.path === current) ?? items[0];
  function toggle(path: string) {
    setOpened(previous => {
      const next = new Set(previous);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return next;
    });
  }
  function handleKey(event: KeyboardEvent<HTMLLIElement>, item: TreeItem) {
    if (event.target !== event.currentTarget || event.nativeEvent.isComposing || event.keyCode === 229) return;
    const row = event.currentTarget;
    const rows = Array.from(row.closest('[role="tree"]')!.querySelectorAll<HTMLElement>('[role="treeitem"]'));
    const index = rows.indexOf(row);
    let next: HTMLElement | null | undefined;
    switch (event.key) {
      case 'Home': next = rows[0]; break;
      case 'End': next = rows.at(-1); break;
      case 'ArrowDown': next = rows[index + 1] ?? rows[0]; break;
      case 'ArrowUp': next = rows.at(index - 1); break;
      case 'ArrowRight':
        if (expanded(item)) next = rows[index + 1];
        else if (item.children.length) toggle(item.path);
        break;
      case 'ArrowLeft':
        if (expanded(item) && !query) toggle(item.path);
        else next = row.parentElement?.closest('[role="treeitem"]');
        break;
      case 'Enter': case ' ': onSelect(item.path); break;
      default: return;
    }
    event.preventDefault();
    event.stopPropagation();
    next?.focus();
  }
  function renderItem(item: TreeItem): ReactNode {
    const selected = item.path === current;
    const open = expanded(item);
    return <li key={item.path} role="treeitem" aria-selected={selected} aria-label={item.name}
      aria-expanded={item.children.length ? open : undefined} tabIndex={item === tabStop ? 0 : -1}
      data-kb-dir-path={item.path} onKeyDown={event => handleKey(event, item)}
      onFocus={event => { if (event.currentTarget === event.target) setFocused(item.path); }}
      onClick={event => {
        event.stopPropagation();
        event.currentTarget.focus({ preventScroll: true });
        if ((event.target as Element).closest('[data-ui-tree-toggle]')) toggle(item.path);
        else onSelect(item.path);
      }}>
      {item.children.length && !query
        ? <span className="ui-tree__toggle" data-ui-tree-toggle><Icon name="chevron-right" /></span>
        : <span className="ui-tree__spacer" aria-hidden="true" />}
      <span className={`ui-tree__label${selected ? ' is-selected' : ''}`} title={item.path}>
        <Icon name="folder" />{item.name}
      </span>
      {open && <ul role="group">{item.children.map(renderItem)}</ul>}
    </li>;
  }
  return <div className="kb-directory-tree">
    <ul className="ui-tree" role="tree" aria-label={label} data-ui-tree>{items.map(renderItem)}</ul>
  </div>;
}

function LibraryGroup({ label, action, children }: { label: string; action?: ReactNode; children: ReactNode }) {
  return <div className="kb-directory-group">
    <details open>
      <summary><Icon name="chevron-right" />{label}</summary>
      {children}
    </details>
    {action}
  </div>;
}

export function KnowledgeBaseDirectory({ t, personal, space, spaces, tree, currentPath, onSelect, onCreate, disabled, retry }: {
  t: T; personal: KbNode[]; space?: SpaceItem; spaces: SpaceItem[]; tree: KbNode[]; currentPath: string;
  onSelect: (id: string, path: string) => void; onCreate: () => void; disabled: boolean; retry?: () => void;
}) {
  const [filter, setFilter] = useState('');
  const query = filter.trim().toLocaleLowerCase();
  const personalLabel = t('kb.workbench.group_personal', '个人知识库');
  const sharedLabel = t('rendererNext.kb.workspaces', '工作空间知识库');
  const externalLabel = t('kb.workbench.group_external', '外部来源');
  const search = t('kb.workbench.side_search', '搜索知识库');
  const roots = useMemo(() => personal.filter(node => node.type === 'dir' && node.path !== 'external'), [personal]);
  const external = personal.find(node => node.type === 'dir' && node.path === 'external');
  const personalPath = !space ? currentPath : undefined;
  const match = (name: string) => name.toLocaleLowerCase().includes(query);
  const selectPersonal = (path: string) => onSelect('', path);
  return <nav className="kb-tree" data-kb-tree aria-label={t('kb.workbench.side_title', '知识库列表')}>
    <div className="kb-tree-head">
      <h2>{t('kb.workbench.side_title', '知识库列表')}</h2>
      <label className="kb-search">
        <Icon name="search" />
        <SharedField id="kb-library-search" type="search" value={filter} onChange={setFilter}
          attrs={{ 'aria-label': search, 'data-kb-library-search': true }}
          placeholder={t('kb.workbench.side_search_placeholder', '搜索知识库…')} />
      </label>
    </div>
    <div className="kb-tree-scroll">
      <LibraryGroup label={personalLabel} action={!space && <SharedButton iconOnly icon="plus"
        disabled={disabled} label={t('kb.workbench.create_personal', '创建个人知识库')}
        attrs={{ 'data-kb-create-library': true }} onClick={onCreate} />}>
        {(!query || match(personalLabel)) && <SharedButton role="ghost" icon="book-open" className="kb-scope-link"
          attrs={{ 'data-kb-personal': true, 'aria-current': personalPath === '' ? 'page' : undefined }}
          label={t('rendererNext.kb.allPersonal', '全部个人资料')} onClick={() => selectPersonal('')} />}
        <DirectoryTree nodes={roots} current={personalPath} label={personalLabel} query={query} onSelect={selectPersonal} />
      </LibraryGroup>
      <LibraryGroup label={sharedLabel}>
        {retry && <SharedButton role="ghost" label={t('rendererNext.kb.retrySpaces', '重新读取空间')} onClick={retry} />}
        {!retry && !spaces.length && <p>{t('kb.workbench.tree_no_space', '暂无共享空间')}</p>}
        {spaces.map(item => {
          const active = item.space_id === space?.space_id;
          if (!active && !match(item.name)) return null;
          return <div key={item.space_id}>
            {match(item.name) && <SharedButton role="ghost" icon="users" className="kb-scope-link"
              label={item.name} attrs={{ title: item.name, 'data-kb-workspace': item.space_id,
                'aria-current': active && !currentPath ? 'page' : undefined }}
              onClick={() => onSelect(item.space_id, '')} />}
            {active && <DirectoryTree nodes={tree} current={currentPath} label={item.name} query={query}
              onSelect={path => onSelect(item.space_id, path)} />}
          </div>;
        })}
      </LibraryGroup>
      <LibraryGroup label={externalLabel}>
        {external ? <>
          {(!query || match(externalLabel)) && <SharedButton role="ghost" icon="globe" className="kb-scope-link"
            label={t('rendererNext.kb.synced', '已同步资料')} attrs={{ 'data-kb-external': true,
              'aria-current': personalPath === 'external' ? 'page' : undefined }} onClick={() => selectPersonal('external')} />}
          <DirectoryTree nodes={external.children ?? []} current={personalPath} label={externalLabel} query={query}
            onSelect={selectPersonal} />
        </> : <p>{t('kb.workbench.external_empty', '暂无外部来源')}</p>}
      </LibraryGroup>
      {query && <p className="kb-tree-no-match" role="status">{t('kb.workbench.tree_no_match', '无匹配知识库')}</p>}
    </div>
  </nav>;
}
