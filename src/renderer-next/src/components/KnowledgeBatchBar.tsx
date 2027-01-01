import { useRef, useState } from 'react';
import type { useI18n } from '../i18n';
import { SharedButton } from './SharedFormControls';

type T = ReturnType<typeof useI18n>['t'];

export function KnowledgeBatchBar({ t, busy, onDelete, onCancel }: {
  t: T; busy: boolean;
  onDelete: () => void; onCancel: () => void;
}) {
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  return <div className="kb-selection-tools" data-kb-batch-bar>
    <div className="kb-content-menu-host" onBlur={event => {
      if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setOpen(false);
    }} onKeyDown={event => {
      if (event.key === 'Escape' && open) { event.stopPropagation(); setOpen(false); trigger.current?.focus(); }
    }}>
      <SharedButton iconOnly role="ghost" icon="more-horizontal" buttonRef={trigger}
        label={t('rendererNext.kb.batch.title', '批量操作')} disabled={busy}
        attrs={{ 'aria-expanded': String(open), 'data-kb-batch-more': true }} onClick={() => setOpen(!open)} />
      {open && <div className="kb-popover-menu">
        <SharedButton icon="trash" role="danger" disabled={busy}
          label={t('kb.workbench.delete_to_trash', '删除到回收站')} attrs={{ 'data-kb-batch-delete': true }}
          onClick={() => { setOpen(false); trigger.current?.focus(); onDelete(); }} />
      </div>}
    </div>
    <SharedButton iconOnly icon="x" role="ghost" disabled={busy}
      label={t('rendererNext.kb.batch.cancel', '取消选择')} attrs={{ 'data-kb-batch-cancel': true }} onClick={onCancel} />
  </div>;
}
