import { useEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type RefObject } from 'react';
import type { useI18n } from '../i18n';
import { Icon } from './Icon';
import { Button, SharedButton, SharedField } from './SharedFormControls';
import { SharedEmptyState } from './SharedPageParts';
import { KB_NOTES_UI_ENABLED } from './knowledgeFeatureFlags';

type T = ReturnType<typeof useI18n>['t'];
export type KbSortBy = 'updated' | 'size' | 'type' | 'name';
export type KbImportKind = 'files' | 'folder' | 'web' | 'transfer' | 'folder-new' | 'note-new' | 'note-import';

type SortOption = { value: KbSortBy; icon: string; key: string; fallback: string; checked(selected: KbSortBy): boolean };

export const CONTENT_SORT_OPTIONS: SortOption[] = [
  { value: 'updated', icon: 'clock', key: 'kb.workbench.sort_updated', fallback: '更新时间',
    checked: selected => selected === 'updated' },
  { value: 'size', icon: 'file', key: 'kb.workbench.sort_size', fallback: '大小',
    checked: selected => selected === 'size' },
  { value: 'type', icon: 'file-text', key: 'kb.workbench.sort_type', fallback: '类型',
    checked: selected => selected === 'type' },
  { value: 'name', icon: 'list-ordered', key: 'kb.workbench.sort_name', fallback: '名称',
    checked: selected => selected === 'name' },
];

export function moveMenuFocus(event: ReactKeyboardEvent<HTMLDivElement>, selector: string) {
  if (event.nativeEvent.isComposing || event.keyCode === 229) return;
  const items = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>(selector));
  if (!items.length) return;
  const current = items.indexOf(document.activeElement as HTMLButtonElement);
  const next = event.key === 'ArrowDown' ? items[(current + 1) % items.length]
    : event.key === 'ArrowUp' ? items[(current + items.length - 1) % items.length]
      : event.key === 'Home' ? items[0]
        : event.key === 'End' ? items.at(-1) : undefined;
  if (!next) return;
  event.preventDefault();
  event.stopPropagation();
  next.focus();
}

export function KnowledgeContentToolbar({ t, count, heading, selecting, search, sortBy, busy, refreshing = false, libraryEmpty = false,
  canCreateFolder, canImport, showGlossary, glossaryTriggerRef, onSearchChange, onSortChange, onRefresh,
  onOpenGlossary, onImport }: {
  t: T; heading?: React.ReactNode; selecting?: boolean; count: number; search: string; sortBy: KbSortBy; busy: boolean; refreshing?: boolean; libraryEmpty?: boolean;
  canCreateFolder: boolean; canImport: boolean; showGlossary: boolean;
  glossaryTriggerRef?: RefObject<HTMLButtonElement | null>;
  onSearchChange: (value: string) => void; onSortChange: (value: KbSortBy) => void;
  onRefresh: () => void; onOpenGlossary: () => void; onImport: (kind: KbImportKind) => void;
}) {
  const [sortOpen, setSortOpen] = useState(false);
  const [importOpen, setImportOpen] = useState(false);
  const [noteMenuOpen, setNoteMenuOpen] = useState(false);
  const importTrigger = useRef<HTMLButtonElement>(null);
  const importMenu = useRef<HTMLDivElement>(null);
  const noteTrigger = useRef<HTMLButtonElement>(null);
  const searchLabel = t('kb.workbench.search_docs_placeholder', '搜索当前目录及子目录的资料…');
  const closeImportMenu = (restoreFocus = false) => {
    setNoteMenuOpen(false);
    setImportOpen(false);
    if (restoreFocus) requestAnimationFrame(() => importTrigger.current?.focus());
  };
  const importItems = [
    { kind: 'files' as const, icon: 'file', key: 'kb.workbench.import_file', fallback: '本地文件',
      disabled: busy, attrs: { 'data-kb-import-menu-top': 'files', 'data-kb-import-menu-file': true } },
    { kind: 'folder' as const, icon: 'folder-open', key: 'kb.workbench.import_dir', fallback: '本地文件夹',
      disabled: busy, attrs: { 'data-kb-import-menu-top': 'folder', 'data-kb-import-menu-folder': true } },
    { kind: 'transfer' as const, icon: 'book-open', key: 'kb.workbench.import_kblib', fallback: '个人知识库',
      disabled: busy, attrs: { 'data-kb-import-menu-top': 'transfer', 'data-kb-import-menu-transfer': true } },
    { kind: 'web' as const, icon: 'globe', key: 'kb.workbench.import_url', fallback: '网页链接',
      disabled: busy, attrs: { 'data-kb-import-menu-top': 'web', 'data-kb-import-menu-web': true } },
    { kind: 'folder-new' as const, icon: 'plus', key: 'kb.workbench.import_folder', fallback: '新建文件夹',
      disabled: !canCreateFolder || busy, attrs: { 'data-kb-import-menu-top': 'folder-new', 'data-kb-import-menu-folder-new': true } },
  ];

  useEffect(() => {
    if (!sortOpen && !importOpen) return;
    function close() { setSortOpen(false); setImportOpen(false); setNoteMenuOpen(false); }
    function handleKey(event: Event) {
      const keyboard = event as KeyboardEvent;
      if (keyboard.isComposing || keyboard.keyCode === 229) return;
      if (keyboard.key !== 'Escape') return;
      keyboard.preventDefault();
      keyboard.stopPropagation();
      if (importOpen && noteMenuOpen) {
        setNoteMenuOpen(false);
        requestAnimationFrame(() => noteTrigger.current?.focus());
        return;
      }
      close();
      if (importOpen) requestAnimationFrame(() => importTrigger.current?.focus());
    }
    function handlePointerDown(event: PointerEvent) {
      const target = event.target;
      if (target instanceof Element && (target.closest('.kb-content-menu-host') ||
        target.closest('.kb-import-menu-host'))) return;
      close();
    }
    document.addEventListener('keydown', handleKey, true);
    document.addEventListener('pointerdown', handlePointerDown, true);
    window.addEventListener('resize', close);
    window.addEventListener('scroll', close, true);
    return () => {
      document.removeEventListener('keydown', handleKey, true);
      document.removeEventListener('pointerdown', handlePointerDown, true);
      window.removeEventListener('resize', close);
      window.removeEventListener('scroll', close, true);
    };
  }, [sortOpen, importOpen, noteMenuOpen]);

  useEffect(() => {
    if (!importOpen) return;
    const timer = window.setTimeout(() => importMenu.current
      ?.querySelector<HTMLButtonElement>('[data-kb-import-menu-item]:not(:disabled):not([hidden])')?.focus(), 0);
    return () => window.clearTimeout(timer);
  }, [importOpen]);

  return <>
    <div className="kb-title-line">
      {heading}
      {canCreateFolder && <SharedButton role="secondary" icon="folder" label={t('rendererNext.kb.newFolder', '新建文件夹')}
        attrs={{ 'data-kb-new-folder': true }} disabled={busy} onClick={() => onImport('folder-new')} />}
        {canImport && <div className="kb-import-menu-host" onBlur={event => {
          if (!event.currentTarget.contains(event.relatedTarget as Node | null)) closeImportMenu();
        }}>
          <SharedButton role={selecting ? 'secondary' : 'primary'} icon="plus" buttonRef={importTrigger} attrs={{
            'data-kb-content-import': true, 'aria-haspopup': 'menu', 'aria-expanded': String(importOpen),
          }} disabled={busy}
          label={t('kb.ui.add', '添加资料')}
          onClick={() => {
            setSortOpen(false);
            setImportOpen(open => !open);
            setNoteMenuOpen(false);
          }} />
          <div ref={importMenu} className="kb-import-menu" role="menu"
            aria-label={t('kb.workbench.import', '导入内容')} data-kb-import-menu hidden={!importOpen}
            onKeyDown={event => moveMenuFocus(event, '[data-kb-import-menu-item]:not(:disabled):not([hidden])')}>
            {importItems.slice(0, 4).map(item => <Button key={item.kind} role="ghost" icon={item.icon}
              disabled={item.disabled} label={t(item.key, item.fallback)} attrs={{
                ...item.attrs, 'data-kb-import-menu-item': item.kind, role: 'menuitem',
              }} onClick={() => { closeImportMenu(); onImport(item.kind); }} />)}
            {KB_NOTES_UI_ENABLED && <>
              <Button role="ghost" icon="file-text" label={t('kb.workbench.import_note', '笔记')} disabled={busy} buttonRef={noteTrigger}
                attrs={{
                  'data-kb-import-menu-top': 'note', 'data-kb-import-menu-note': true,
                  'data-kb-import-menu-item': 'note', role: 'menuitem',
                  'aria-haspopup': 'true', 'aria-expanded': String(noteMenuOpen),
                }} onClick={() => setNoteMenuOpen(open => !open)} />
              <div className="kb-import-submenu" role="group" aria-label={t('kb.workbench.import_note', '笔记')}
                data-kb-import-note-submenu hidden={!noteMenuOpen}>
                <Button role="ghost" icon="plus" disabled={busy}
                  label={t('kb.workbench.import_note_new', '新建笔记')} attrs={{
                    'data-kb-import-menu-item': 'note-new', role: 'menuitem',
                  }} onClick={() => { closeImportMenu(); onImport('note-new'); }} />
                <Button role="ghost" icon="upload" disabled={busy}
                  label={t('kb.workbench.import_note_import', '导入笔记')} attrs={{
                    'data-kb-import-menu-item': 'note-import', role: 'menuitem',
                  }} onClick={() => { closeImportMenu(); onImport('note-import'); }} />
              </div>
            </>}
            {importItems.slice(4).map(item => <Button key={item.kind} role="ghost" icon={item.icon}
              disabled={item.disabled} label={t(item.key, item.fallback)} attrs={{
                ...item.attrs, 'data-kb-import-menu-item': item.kind, role: 'menuitem',
              }} onClick={() => { closeImportMenu(); onImport(item.kind); }} />)}
          </div>
        </div>}
    </div>
    <div className="kb-content-bar" data-kb-content-toolbar>
      <strong>{t('kb.workbench.content', '内容')} <span>({count})</span></strong>
      <label className="kb-search">
        <Icon name="search" />
        <SharedField id="kb-doc-search" type="search" value={search} onChange={onSearchChange}
          attrs={{ 'data-kb-search': true, 'aria-label': searchLabel }} placeholder={searchLabel} />
      </label>
      <div className="kb-content-tools">
        <div className="kb-content-menu-host" onBlur={event => {
          if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setSortOpen(false);
        }}>
          <SharedButton icon="list-ordered" role="secondary"
            label={t('kb.workbench.sort', '排序')}
            attrs={{ 'data-kb-sort': true, 'aria-haspopup': 'menu', 'aria-expanded': String(sortOpen) }}
            onClick={() => { setImportOpen(false); setSortOpen(open => !open); }} />
          <div className="kb-popover-menu" role="menu" aria-label={t('kb.workbench.sort', '排序')}
            data-kb-sort-menu hidden={!sortOpen} onKeyDown={event => moveMenuFocus(event, '[data-kb-sort-option]:not(:disabled):not([hidden])')}>
            {CONTENT_SORT_OPTIONS.map(option => <Button key={option.value} role="ghost" icon={option.icon}
              label={t(option.key, option.fallback)} attrs={{
                'data-kb-sort-option': option.value, role: 'menuitemradio',
                'aria-checked': option.checked(sortBy) ? 'true' : 'false',
              }} onClick={() => { setSortOpen(false); onSortChange(option.value); }} />)}
          </div>
        </div>
        <SharedButton iconOnly icon="refresh" label={t('rendererNext.kb.resetSortRefresh', '重置排序并刷新')}
          attrs={{ 'data-kb-refresh': 'reset-sort' }} disabled={busy || refreshing} onClick={onRefresh} />
        {showGlossary && <SharedButton iconOnly role="ghost" icon="panel" buttonRef={glossaryTriggerRef}
          label={t('kb.workbench.glossary', '转写词表')} busy={busy}
          attrs={{ 'data-kb-glossary-entry': true }} disabled={busy} onClick={onOpenGlossary} />}
      </div>
    </div>
    {libraryEmpty && canImport && <div className="kb-empty-state-block" data-kb-empty-block>
      <SharedEmptyState icon="panel" status={{ 'data-kb-tree-status': 'empty' }}
        title={t('kb.ui.empty', '这里还没有资料')} />
      <p className="kb-empty-library-description" data-kb-empty-library-description>
        {t('rendererNext.kb.emptyLibraryDescription', '支持文件、文件夹、网页等多种方式导入')}
      </p>
      <SharedButton className="kb-empty-add-content" role="primary" icon="plus" label={t('kb.ui.add', '添加资料')}
        attrs={{ 'data-kb-empty-add-content': true }} disabled={busy}
        onClick={() => importTrigger.current?.click()} />
    </div>}
  </>;
}
