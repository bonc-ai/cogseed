import { useEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react';
import type { useI18n } from '../i18n';
import { imageData } from './knowledgeDocumentMarkup';
import { Icon } from './Icon';
import { Button, SharedButton } from './SharedFormControls';

type T = ReturnType<typeof useI18n>['t'];

export type KbProfileMenuAction = 'refresh' | 'rename' | 'delete';

export const PROFILE_MENU_ITEMS: Array<{
  action: KbProfileMenuAction;
  icon: string;
  key: string;
  fallback: string;
  danger: boolean;
}> = [
  { action: 'refresh', icon: 'refresh', key: 'rendererNext.refreshKnowledgeBase', fallback: '刷新知识库', danger: false },
  { action: 'rename', icon: 'edit-pencil', key: 'kb.workbench.menu_rename', fallback: '重命名', danger: false },
  { action: 'delete', icon: 'trash-2', key: 'kb.workbench.delete_to_trash', fallback: '删除到回收站', danger: true },
];

export function KnowledgeLibraryProfileCard({ t, title, ownerLabel, description, cover, categoryLabel,
  membersLabel, shareVisible, disabled, editable = true, onEditProfile, onAction }: {
  t: T; title: string; ownerLabel: string; description?: string; cover?: string; categoryLabel: string;
  membersLabel?: string; shareVisible: boolean; disabled: boolean; editable?: boolean;
  onEditProfile: () => void; onAction: (action: KbProfileMenuAction) => void;
}) {
  const [menuOpen, setMenuOpen] = useState(false);
  const [shareNotice, setShareNotice] = useState('');
  const menuHost = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const actions = shareVisible || editable ? PROFILE_MENU_ITEMS : [];
  const ownerInitial = (title || ownerLabel).trim().charAt(0).toUpperCase() || ownerLabel.charAt(0);
  const validCover = cover && imageData.test(cover) ? cover : undefined;

  function moveMenuFocus(event: ReactKeyboardEvent<HTMLDivElement>) {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    const items = Array.from(menuHost.current?.querySelectorAll<HTMLButtonElement>(
      '[data-kb-profile-menu-action]:not(:disabled)') ?? []);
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

  function activateFromKeyboard(event: ReactKeyboardEvent<HTMLDivElement>) {
    if (event.nativeEvent.isComposing || event.keyCode === 229 || event.key !== 'Enter') return;
    const active = document.activeElement;
    if (!(active instanceof HTMLButtonElement) || !menuHost.current?.contains(active)) return;
    event.preventDefault();
    active.click();
  }

  useEffect(() => {
    if (!menuOpen) return;
    menuHost.current?.querySelector<HTMLButtonElement>('[data-kb-profile-menu-action]:not(:disabled)')?.focus();
    function dismissOutside(event: PointerEvent) {
      if (event.target instanceof Node && !menuHost.current?.contains(event.target)) setMenuOpen(false);
    }
    function handleKey(event: Event) {
      const keyboard = event as KeyboardEvent;
      if (keyboard.isComposing || keyboard.keyCode === 229) return;
      if (keyboard.key === 'Escape') {
        keyboard.preventDefault();
        keyboard.stopPropagation();
        setMenuOpen(false);
      }
    }
    document.addEventListener('pointerdown', dismissOutside);
    document.addEventListener('keydown', handleKey, true);
    window.addEventListener('resize', closeMenu);
    window.addEventListener('scroll', closeMenu, true);
    return () => {
      document.removeEventListener('pointerdown', dismissOutside);
      document.removeEventListener('keydown', handleKey, true);
      window.removeEventListener('resize', closeMenu);
      window.removeEventListener('scroll', closeMenu, true);
      trigger.current?.focus({ preventScroll: true });
    };
  }, [menuOpen]);

  function closeMenu() { setMenuOpen(false); }

  return <section className="kb-library-profile" data-kb-profile-card={title}>
    <span className="kb-library-cover" data-kb-profile-cover>
      {validCover ? <img src={validCover} alt="" /> : <Icon name="folder" />}
    </span>
    <div className="kb-library-info">
      <div className="kb-current-head">
        <h3 title={title}>{title}</h3>
        {editable && <SharedButton iconOnly icon="edit-pencil"
          label={t('rendererNext.kb.editLibrary', '编辑知识库信息')} disabled={disabled}
          attrs={{ 'data-kb-profile-edit': true }} onClick={onEditProfile} />}
      </div>
      {description && <p title={description}>{description}</p>}
      <div className="kb-profile-meta">
        <span data-kb-profile-owner>
          <span className="kb-owner-avatar" aria-hidden="true">{ownerInitial}</span>
          {ownerLabel}
        </span>
        <span data-kb-profile-category>{categoryLabel}</span>
        {membersLabel && <span data-kb-profile-members title={membersLabel}><Icon name="users" />{membersLabel}</span>}
      </div>
      {shareNotice && <p role="status" data-kb-profile-share-notice>{shareNotice}</p>}
    </div>
    <div className="kb-profile-actions">
      {shareVisible && <SharedButton role="secondary" icon="share-2"
        label={t('rendererNext.kb.shareLibrarySoon', '分享知识库（待开发）')}
        attrs={{ 'data-kb-profile-share': true }}
        onClick={() => setShareNotice(t('rendererNext.kb.membersUnavailable',
          '成员管理暂未开放，属于共享知识库后续范围。'))} />}
      {actions.length > 0 && <div className="kb-profile-menu-host">
        <Button buttonRef={trigger} role="ghost" iconOnly icon="more-horizontal"
          label={t('rendererNext.kb.profileMenu', '更多操作')}
          attrs={{ 'data-kb-profile-menu': true, 'aria-haspopup': 'menu',
            'aria-expanded': String(menuOpen) }}
          onClick={() => setMenuOpen(open => !open)} />
        {menuOpen && <div ref={menuHost} className="kb-context-menu kb-profile-menu" role="menu"
          aria-label={t('rendererNext.kb.profileMenu', '更多操作')} data-kb-profile-menu-popup
          onKeyDown={event => { moveMenuFocus(event); activateFromKeyboard(event); }}>
          {actions.map(item => <Button key={item.action} role={item.danger ? 'danger' : 'ghost'} icon={item.icon}
            disabled={disabled} label={t(item.key, item.fallback)}
            attrs={{ 'data-kb-profile-menu-action': item.action, role: 'menuitem' }}
            onClick={() => { closeMenu(); onAction(item.action); }} />)}
        </div>}
      </div>}
    </div>
  </section>;
}
