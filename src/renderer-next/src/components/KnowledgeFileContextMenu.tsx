import { useEffect, useRef, type KeyboardEvent as ReactKeyboardEvent, type ReactElement } from 'react';
import type { useI18n } from '../i18n';
import { createPortal } from 'react-dom';
import { Button } from './SharedFormControls';

type T = ReturnType<typeof useI18n>['t'];
export type KbFileMenuTarget = { path: string; type: 'file' | 'dir' };
export type KbFileMenuAction =
  | { kind: 'open' }
  | { kind: 'mindmap' }
  | { kind: 'rename' }
  | { kind: 'delete' }
  | { kind: 'reveal' };

export function fileContextActions({ target, readOnly }: {
  target: KbFileMenuTarget | null; readOnly: boolean;
}): KbFileMenuAction[] {
  if (!target || readOnly) return target?.type === 'file' ? [{ kind: 'reveal' }] : [];
  if (target.type === 'dir') return [{ kind: 'rename' }, { kind: 'delete' }];
  return [{ kind: 'mindmap' }, { kind: 'rename' }, { kind: 'delete' }, { kind: 'reveal' }];
}

export function moveFileMenuFocus(key: string, current: number, count: number): number | null {
  if (!count || current < 0 || current >= count) return null;
  if (key === 'ArrowDown') return (current + 1) % count;
  if (key === 'ArrowUp') return (current + count - 1) % count;
  if (key === 'Home') return 0;
  if (key === 'End') return count - 1;
  if (key === 'Enter') return current;
  return null;
}

const ACTION_META = {
  mindmap: { icon: 'brain-circuit', key: 'kb.workbench.gen_mindmap', fallback: '生成脑图', danger: false },
  rename: { icon: 'edit-pencil', key: 'kb.workbench.menu_rename', fallback: '重命名', danger: false },
  delete: { icon: 'trash-2', key: 'kb.workbench.delete_to_trash', fallback: '删除到回收站', danger: true },
  reveal: { icon: 'external', key: 'kb.workbench.reveal_file', fallback: '在文件夹中显示', danger: false },
} as const;

export function KnowledgeFileContextMenu({ t, target, readOnly, disabled, position, trigger,
  onClose, onAction }: {
  t: T; target: KbFileMenuTarget | null; readOnly: boolean; disabled: boolean;
  position?: { x: number; y: number }; trigger?: HTMLElement | null;
  onClose: () => void; onAction: (action: KbFileMenuAction) => void;
}): ReactElement | null {
  const host = useRef<HTMLDivElement>(null);
  const actions = fileContextActions({ target, readOnly });
  useEffect(() => {
    if (!target || !actions.length) return;
    host.current?.querySelector<HTMLButtonElement>('button:not(:disabled)')?.focus();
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
      trigger?.focus({ preventScroll: true });
    };
  }, [actions.length, onClose, target, trigger]);

  if (!target || !actions.length) return null;

  function select(action: KbFileMenuAction) {
    // The confirmation dialog captures its return target before effect cleanup.
    trigger?.focus({ preventScroll: true });
    onClose();
    onAction(action);
  }

  function handleKey(event: ReactKeyboardEvent<HTMLDivElement>) {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    const items = Array.from(host.current?.querySelectorAll<HTMLButtonElement>('button:not(:disabled)') ?? []);
    const current = items.indexOf(document.activeElement as HTMLButtonElement);
    const next = moveFileMenuFocus(event.key, current, items.length);
    if (next == null) return;
    event.preventDefault();
    event.stopPropagation();
    if (event.key === 'Enter') {
      const item = items[next];
      if (item) {
        const kind = item.getAttribute('data-kb-file-context-action') as KbFileMenuAction['kind'];
        if (kind) { select({ kind } as KbFileMenuAction); return; }
      }
    }
    items[next]?.focus();
  }

  return createPortal(
    <div ref={host} className="kb-context-menu kb-file-context-menu" role="menu"
      aria-label={t('rendererNext.kb.fileActions', '文件操作')} data-kb-file-context-menu
      data-kb-file-context-target={target.path}
      onKeyDown={handleKey}
      style={{ left: position?.x, top: position?.y }}>
      {actions.map(action => {
        const meta = ACTION_META[action.kind as keyof typeof ACTION_META];
        return <Button key={action.kind} role={meta.danger ? 'danger' : 'ghost'} icon={meta.icon}
          disabled={disabled} label={t(meta.key, meta.fallback)}
          attrs={{ 'data-kb-file-context-action': action.kind, role: 'menuitem' }}
          onClick={() => select(action)} />;
      })}
    </div>,
    document.body,
  );
}
