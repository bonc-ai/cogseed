import { useCallback, useEffect, useRef, useState } from 'react';
import { dataSettings, type RecycleBatch } from '../api/desktopSettings';
import type { useI18n } from '../i18n';
import { ContactsDialog } from './ContactsDialog';
import { SharedButton } from './SharedFormControls';
import { Icon } from './Icon';

export function KnowledgeRecycle({ t, accountGeneration, onClose, onRestore }: {
  t: ReturnType<typeof useI18n>['t'];
  accountGeneration: { current: number };
  onClose: () => void;
  onRestore: () => Promise<void>;
}) {
  const [generation] = useState(accountGeneration.current);
  const [items, setItems] = useState<RecycleBatch[]>();
  const [message, setMessage] = useState('');
  const [failed, setFailed] = useState(false);
  const [restoring, setRestoring] = useState('');
  const live = useRef(false);
  const load = useCallback(async () => {
    setFailed(false);
    try {
      const batches = await dataSettings.list();
      if (live.current && generation === accountGeneration.current) {
        setItems(batches.filter(row => row.source === 'app' &&
          ['context', 'workspace', 'space_file'].includes(row.kind ?? '')));
      }
    } catch {
      if (live.current) setFailed(true);
    }
  }, [generation, accountGeneration]);
  useEffect(() => {
    live.current = true;
    void load();
    return () => { live.current = false; };
  }, [load]);

  async function restore(id: string) {
    if (restoring || generation !== accountGeneration.current) return;
    setRestoring(id);
    setMessage('');
    try {
      const result = await dataSettings.restore(id);
      if (!live.current || generation !== accountGeneration.current) return;
      const skipped = result.skipped_paths?.length ?? 0;
      setMessage(t('kb.ui.receipt', undefined, {
        restored: result.restored - skipped, skipped, failed: result.failed_paths.length,
      }));
      await Promise.all([load(), onRestore()]);
    } catch {
      if (live.current) setFailed(true);
    } finally {
      if (live.current) setRestoring('');
    }
  }
  return <ContactsDialog title={t('settings.recycle.title')} busy={!!restoring}
    description={t('kb.ui.binHelp')} initialFocus="[data-kb-bin-close]"
    onClose={() => { if (!restoring) onClose(); }}
    footer={<SharedButton role="secondary" label={t('common.close')} disabled={!!restoring}
      attrs={{ 'data-kb-bin-close': true }} onClick={onClose} />}>
    {message && <p role="status" data-kb-restore-result>{message}</p>}
    {failed ? <div role="alert">{t('kb.ui.binFailed')}
      <SharedButton role="ghost" label={t('rendererNext.retry')} onClick={() => void load()} /></div>
      : !items ? <p role="status">{t('common.loading')}</p>
      : !items.length ? <p>{t('settings.recycle.empty')}</p>
      : <div className="kb-recycle" data-kb-recycle-list>
        {items.map(batch => <div key={batch.id}>
          <Icon name={batch.kind === 'workspace' ? 'users' : 'folder'} />
          <div><strong>{batch.display_title || batch.label || t('settings.recycle.display_unknown')}</strong>
            <small>{batch.display_summary}</small>
            <small>{new Date(batch.created_at_ms).toLocaleString(document.documentElement.lang)}</small>
          </div>
          <SharedButton role="secondary" icon="undo" label={t('settings.recycle.restore')}
            disabled={!!restoring} busy={batch.id === restoring}
            attrs={{ 'data-kb-restore': batch.id }} onClick={() => void restore(batch.id)} />
        </div>)}
      </div>}
  </ContactsDialog>;
}
