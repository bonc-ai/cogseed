import { useRef, useState } from 'react';
import { recycleAssistant } from '../api/agents';
import type { Bot } from '../api/directory';
import type { useI18n } from '../i18n';
import { ContactsDialog } from './ContactsDialog';
import { SharedButton } from './SharedFormControls';

export function AssistantDelete({ assistant, t, accountGeneration, onRemoved }: {
  assistant: Bot;
  t: ReturnType<typeof useI18n>['t'];
  accountGeneration: { current: number };
  onRemoved: (id: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [errorKey, setErrorKey] = useState<string>();
  const pending = useRef(false);
  const title = t('rendererNext.assistantDelete.title');

  function close() {
    if (!pending.current) setOpen(false);
  }

  async function remove() {
    if (pending.current) return;
    const account = accountGeneration.current;
    pending.current = true;
    setBusy(true);
    setErrorKey(undefined);
    try {
      const deleted = await recycleAssistant(assistant.agent_id);
      if (accountGeneration.current !== account) return;
      if (!deleted) {
        setErrorKey('rendererNext.assistantDelete.failed');
        return;
      }
      setOpen(false);
      onRemoved(assistant.agent_id);
    } catch (error) {
      if (accountGeneration.current !== account) return;
      const code = (error as { code?: string })?.code;
      setErrorKey(code === 'E_ASSISTANT_LIFECYCLE_ACTIVE_WORK' ? 'rendererNext.assistantDelete.activeWork'
        : code === 'E_EDUSEED_DELETE_CONFIRM_REQUIRED' ? 'rendererNext.assistantDelete.useEducation'
          : 'rendererNext.assistantDelete.failed');
    } finally {
      pending.current = false;
      if (accountGeneration.current === account) setBusy(false);
    }
  }

  return <>
    <SharedButton label={title} role="danger" icon="trash-2" attrs={{ 'data-assistant-delete': '' }} onClick={() => {
      setErrorKey(undefined);
      setOpen(true);
    }} />
    {open && <ContactsDialog title={title}
      description={t('rendererNext.assistantDelete.confirm', undefined, { name: assistant.name })}
      alert onClose={close} initialFocus="[data-assistant-delete-cancel]" footer={<>
        <SharedButton label={t('common.cancel')} role="secondary" disabled={busy}
          attrs={{ 'data-assistant-delete-cancel': '' }} onClick={close} />
        <SharedButton label={busy ? t('rendererNext.assistantDelete.busy') : title} role="danger" disabled={busy}
          attrs={{ 'data-assistant-delete-confirm': '' }} onClick={() => void remove()} />
      </>}>
      {busy && <p role="status">{t('rendererNext.assistantDelete.busy')}</p>}
      {errorKey && <p className="plugin-install-error" role="alert">{t(errorKey)}</p>}
    </ContactsDialog>}
  </>;
}
