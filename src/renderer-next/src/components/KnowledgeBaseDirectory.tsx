import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState,
  type KeyboardEvent as ReactKeyboardEvent, type MouseEvent as ReactMouseEvent, type ReactNode } from 'react';
import type { KbNode } from '../api/kb';
import type { SpaceItem } from '../api/spaces';
import type { useI18n } from '../i18n';
import { hasDroppedFiles, leftDropBoundary, readDroppedFiles } from '../utils/fileDrop';
import { createPortal } from 'react-dom';
import { Button, SharedButton, SharedField } from './SharedFormControls';
import { Icon } from './Icon';

type T = ReturnType<typeof useI18n>['t'];
export type KbDirectoryTarget =
  | { kind: 'node'; scopeId: string; node: KbNode }
  | { kind: 'workspace'; scopeId: string; space: SpaceItem };
export type KbDirectoryAction = 'rename' | 'delete';
type TreeItem = { node: KbNode; path: string; name: string; children: TreeItem[] };
type DirectoryMenu = { target: KbDirectoryTarget; x: number; y: number; trigger: HTMLElement | null };

export function DirectoryTree({ nodes, current, label, query, onSelect, moreLabel, onContextAction, onDropFiles }: {
  nodes: KbNode[]; current?: string; label: string; query: string; onSelect: (path: string) => void;
  moreLabel?: string;
  onContextAction?: (node: KbNode, event: ReactMouseEvent<HTMLElement>) => void;
  onDropFiles?: (files: readonly File[], targetDirectory: string) => void;
}) {
  const [opened, setOpened] = useState(new Set<string>());
  const [focused, setFocused] = useState<string>();
  const [dropPath, setDropPath] = useState<string | null>(null);
  const items = useMemo(() => {
    const collect = (entries: KbNode[]): TreeItem[] => entries.flatMap(node => {
      if (node.type !== 'dir') return [];
      const children = collect(node.children ?? []);
      if (query && !node.name.toLocaleLowerCase().includes(query) && !children.length) return [];
      return [{ node, path: node.path, name: node.name, children }];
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
  function handleKey(event: ReactKeyboardEvent<HTMLLIElement>, item: TreeItem) {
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
    const dragOver = Boolean(onDropFiles && dropPath === item.path);
    return <li key={item.path} role="treeitem" aria-selected={selected} aria-label={item.name}
      aria-expanded={item.children.length ? open : undefined} tabIndex={item === tabStop ? 0 : -1}
      className={dragOver ? 'is-drag-over' : undefined}
      data-kb-dir-path={item.path} data-kb-tree-drop-active={dragOver || undefined}
      onKeyDown={event => handleKey(event, item)}
      onContextMenu={event => {
        event.currentTarget.focus({ preventScroll: true });
        onContextAction?.(item.node, event);
      }}
      onDragOver={onDropFiles ? event => {
        if (event.defaultPrevented || !hasDroppedFiles(event.dataTransfer)) return;
        event.preventDefault();
        event.dataTransfer.dropEffect = 'copy';
        if (dropPath !== item.path) setDropPath(item.path);
      } : undefined}
      onDragLeave={onDropFiles ? event => {
        if (leftDropBoundary(event.currentTarget, event.relatedTarget)) {
          setDropPath(currentDrop => currentDrop === item.path ? null : currentDrop);
        }
      } : undefined}
      onDrop={onDropFiles ? event => {
        if (event.defaultPrevented || !hasDroppedFiles(event.dataTransfer)) return;
        event.preventDefault();
        setDropPath(null);
        const files = readDroppedFiles(event.dataTransfer);
        if (files.length) onDropFiles(files, item.path);
      } : undefined}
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
      {onContextAction && moreLabel && <SharedButton iconOnly icon="more-horizontal" role="ghost"
        label={moreLabel + ' · ' + item.name} attrs={{ 'data-kb-manage-dir': item.path, 'aria-haspopup': 'menu' }}
        onClick={event => onContextAction(item.node, event)} />}
      {open && <ul role="group">{item.children.map(renderItem)}</ul>}
    </li>;
  }
  return <div className="kb-directory-tree">
    <ul className="ui-tree" role="tree" aria-label={label} data-ui-tree>{items.map(renderItem)}</ul>
  </div>;
}

function KnowledgeDirectoryContextMenu({ t, menu, onClose, onAction }: {
  t: T; menu: DirectoryMenu; onClose: () => void;
  onAction: (target: KbDirectoryTarget, action: KbDirectoryAction) => void;
}) {
  const host = useRef<HTMLDivElement>(null);
  const actions = [
    { action: 'rename' as const, icon: 'edit-pencil', key: 'kb.workbench.menu_rename', fallback: '重命名', danger: false },
    { action: 'delete' as const, icon: 'trash-2', key: 'kb.workbench.delete_to_trash', fallback: '删除到回收站', danger: true },
  ];

  function moveFocus(event: ReactKeyboardEvent<HTMLDivElement>) {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    const items = Array.from(host.current?.querySelectorAll<HTMLButtonElement>('[data-kb-context-action]') ?? []);
    if (!items.length) return;
    const current = items.indexOf(document.activeElement as HTMLButtonElement);
    const next = event.key === 'ArrowDown' ? items[(current + 1) % items.length]
      : event.key === 'ArrowUp' ? items[(current + items.length - 1) % items.length]
        : event.key === 'Home' ? items[0]
          : event.key === 'End' ? items.at(-1) : undefined;
    if (!next) return;
    event.preventDefault();
    next.focus();
  }

  useEffect(() => {
    host.current?.querySelector<HTMLButtonElement>('[data-kb-context-action]')?.focus();
    function dismissOutside(event: PointerEvent) {
      if (event.target instanceof Node && !host.current?.contains(event.target)) onClose();
    }
    function handleKey(event: Event) {
      const keyboard = event as KeyboardEvent;
      if (keyboard.isComposing || keyboard.keyCode === 229) return;
      if (keyboard.key === 'Escape') {
        keyboard.preventDefault();
        keyboard.stopPropagation();
        onClose();
      }
    }
    document.addEventListener('pointerdown', dismissOutside);
    document.addEventListener('keydown', handleKey, true);
    window.addEventListener('resize', onClose);
    window.addEventListener('scroll', onClose, true);
    return () => {
      document.removeEventListener('pointerdown', dismissOutside);
      document.removeEventListener('keydown', handleKey, true);
      window.removeEventListener('resize', onClose);
      window.removeEventListener('scroll', onClose, true);
    };
  }, [onClose]);

  return createPortal(
    <div ref={host} className="kb-context-menu" role="menu" data-kb-context-menu
      aria-label={t('kb.workbench.side_title', '知识库目录')} onKeyDown={moveFocus}
      style={{ left: menu.x, top: menu.y }}>
      {actions.map(item => <Button key={item.action} role={item.danger ? 'danger' : 'ghost'} icon={item.icon}
        className="kb-context-menu-item" label={t(item.key, item.fallback)}
        attrs={{ 'data-kb-context-action': item.action, role: 'menuitem' }}
        onClick={() => { onAction(menu.target, item.action); onClose(); }} />)}
    </div>,
    document.body,
  );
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

export function KnowledgeBaseDirectory({ t, personal, space, spaces, tree, currentPath, onSelect, onCreatePersonal, onCreateShared,
  onDirectoryAction, onDropFiles, footer, disabled, retry, sidebarHidden, onToggleSidebar }: {
  t: T; personal: KbNode[]; space?: SpaceItem; spaces: SpaceItem[]; tree: KbNode[]; currentPath: string;
  onSelect: (id: string, path: string) => void; onCreatePersonal: () => void; onCreateShared: () => void;
  onDirectoryAction: (target: KbDirectoryTarget, action: KbDirectoryAction) => void;
  onDropFiles?: (files: readonly File[], targetDirectory: string) => void;
  footer: ReactNode; disabled: boolean; retry?: () => void;
  sidebarHidden: boolean; onToggleSidebar: () => void;
}) {
  const [filter, setFilter] = useState('');
  const [directoryMenu, setDirectoryMenu] = useState<DirectoryMenu | null>(null);
  const query = filter.trim().toLocaleLowerCase();
  const personalLabel = t('kb.workbench.group_personal', '个人知识库');
  const sharedLabel = t('rendererNext.kb.workspaces', '工作空间知识库');
  const more = t('rendererNext.kb.profileMenu', '更多操作');
  const search = t('kb.workbench.side_search', '查找目录');
  const roots = useMemo(() => personal.filter(node => node.type === 'dir' && node.path !== 'external'), [personal]);

  const personalPath = !space ? currentPath : undefined;
  const match = (name: string) => name.toLocaleLowerCase().includes(query);
  const selectPersonal = (path: string) => onSelect('', path);
  const closeDirectoryMenu = useCallback(() => {
    setDirectoryMenu(current => {
      current?.trigger?.focus({ preventScroll: true });
      return null;
    });
  }, []);
  const openDirectoryMenu = useCallback((target: KbDirectoryTarget, event: ReactMouseEvent<HTMLElement>) => {
    event.preventDefault();
    event.stopPropagation();
    if (disabled) return;
    const row = event.currentTarget;
    const trigger = (event.target as Element).closest<HTMLElement>('button') ?? row;
    trigger.focus({ preventScroll: true });
    const bounds = row.getBoundingClientRect();
    const keyboard = event.clientX === 0 && event.clientY === 0;
    const x = keyboard ? bounds.left + 8 : event.clientX;
    const y = keyboard ? bounds.bottom + 4 : event.clientY;
    setDirectoryMenu({
      target,
      x: Math.max(8, Math.min(x, window.innerWidth - 208)),
      y: Math.max(8, Math.min(y, window.innerHeight - 132)),
      trigger: document.activeElement instanceof HTMLElement ? document.activeElement : row,
    });
  }, [disabled]);
  const runDirectoryAction = useCallback((target: KbDirectoryTarget, action: KbDirectoryAction) => {
    onDirectoryAction(target, action);
  }, [onDirectoryAction]);
  return <nav className="kb-tree" data-kb-tree aria-label={t('kb.workbench.side_title', '知识库目录')}>
    <div className="kb-tree-head">
      <h2>{t('kb.workbench.side_title', '知识库目录')}</h2>
      <SharedButton iconOnly icon="panel-list" className="kb-sidebar-toggle"
        attrs={{ 'data-kb-toggle-sidebar': true, 'aria-expanded': String(!sidebarHidden) }}
        label={sidebarHidden ? t('kb.workbench.side_expand', '展开知识库列表') : t('kb.workbench.side_collapse', '收起知识库列表')}
        onClick={onToggleSidebar} />
      <label className="kb-search">
        <Icon name="search" />
        <SharedField id="kb-library-search" type="search" value={filter} onChange={setFilter}
          attrs={{ 'aria-label': search, 'data-kb-library-search': true }}
          placeholder={t('kb.workbench.side_search_placeholder', '查找目录…')} />
      </label>
    </div>
    <div className="kb-tree-scroll">
      <LibraryGroup label={personalLabel} action={<SharedButton iconOnly icon="plus"
        disabled={disabled} label={t('kb.workbench.create_personal', '新建个人知识库')}
        attrs={{ 'data-kb-create-library': true }} onClick={onCreatePersonal} />}>
        {(!query || match(personalLabel)) && <SharedButton role="ghost" icon="book-open" className="kb-scope-link kb-aggregate-link"
          attrs={{ 'data-kb-personal': true, 'data-kb-aggregate': 'true', 'aria-current': personalPath === '' ? 'page' : undefined }}
          label={t('rendererNext.kb.allPersonal', '全部个人资料')} onClick={() => selectPersonal('')} />}
        <DirectoryTree moreLabel={more} nodes={roots} current={personalPath} label={personalLabel} query={query} onSelect={selectPersonal}
          onDropFiles={!disabled && !space ? onDropFiles : undefined}
          onContextAction={(node, event) => openDirectoryMenu({ kind: 'node', scopeId: '', node }, event)} />
      </LibraryGroup>
      <LibraryGroup label={sharedLabel} action={<SharedButton iconOnly icon="plus"
        disabled={disabled} label={t('kb.workbench.create_workspace', '新建工作空间知识库')}
        attrs={{ 'data-kb-create-shared-library': true }} onClick={onCreateShared} />}>
        {retry && <SharedButton role="ghost" label={t('rendererNext.kb.retrySpaces', '重新读取空间')} onClick={retry} />}
        {!retry && !spaces.length && <p>{t('kb.workbench.tree_no_space', '暂无共享空间')}</p>}
        {spaces.map(item => {
          const active = item.space_id === space?.space_id;
          if (!active && !match(item.name)) return null;
          return <div key={item.space_id}>
            {match(item.name) && <div className="kb-scope-row" onContextMenu={event => openDirectoryMenu(
              { kind: 'workspace', scopeId: item.space_id, space: item }, event)}>
              <SharedButton role="ghost" icon="users" className="kb-scope-link"
                label={item.name} attrs={{ title: item.name, 'data-kb-workspace': item.space_id,
                  'aria-current': active && !currentPath ? 'page' : undefined }}
                onClick={() => onSelect(item.space_id, '')} />
              <SharedButton iconOnly icon="more-horizontal" role="ghost" disabled={disabled}
                label={more + ' · ' + item.name} attrs={{ 'data-kb-manage-space': item.space_id, 'aria-haspopup': 'menu' }}
                onClick={event => openDirectoryMenu({ kind: 'workspace', scopeId: item.space_id, space: item }, event)} />
            </div>}
            {active && <DirectoryTree moreLabel={more} nodes={tree} current={currentPath} label={item.name} query={query}
              onSelect={path => onSelect(item.space_id, path)}
              onDropFiles={!disabled ? onDropFiles : undefined}
              onContextAction={(node, event) => openDirectoryMenu(
                { kind: 'node', scopeId: item.space_id, node }, event)} />}
          </div>;
        })}
      </LibraryGroup>
      {query && <p className="kb-tree-no-match" role="status">{t('kb.workbench.tree_no_match', '无匹配知识库')}</p>}
    </div>
    {footer}
    {directoryMenu && <KnowledgeDirectoryContextMenu t={t} menu={directoryMenu}
      onClose={closeDirectoryMenu} onAction={runDirectoryAction} />}
  </nav>;
}
