import { useCallback, useEffect, useId, useRef, useState } from 'react';
import {
  listWorkspaceAssistants, readWorkspaceTask, type SpaceConversation, type WorkspaceAsset, type WorkspaceMessage,
} from '../api/spaces';
import type { useI18n } from '../i18n';
import { ContactsDialog } from './ContactsDialog';
import { WorkspaceAction, WorkspaceSelect } from './WorkspaceConfiguration';

type T = ReturnType<typeof useI18n>['t'];
type Account = { current: number };

export function WorkspaceTaskHistory({ task, spaceId, accountGeneration, onClose, t }: {
  task: SpaceConversation; spaceId: string; accountGeneration: Account; onClose: () => void; t: T;
}) {
  const [messages, setMessages] = useState<WorkspaceMessage[]>([]);
  const [next, setNext] = useState<number | null>(null);
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState(false);
  const request = useRef(0);
  const failedBefore = useRef<number | undefined>(undefined);

  const load = useCallback(async (before?: number) => {
    const id = ++request.current;
    const account = accountGeneration.current;
    const current = () => id === request.current && account === accountGeneration.current;
    setBusy(true);
    setError(false);
    try {
      const result = await readWorkspaceTask(spaceId, task, before);
      if (!current()) return;
      setNext(result.next_cursor);
      setMessages(previous => before === undefined ? result.history
        : [...result.history.filter(message => !previous.some(old => old.id === message.id)), ...previous]);
    } catch {
      if (!current()) return;
      failedBefore.current = before;
      setError(true);
    } finally {
      if (current()) setBusy(false);
    }
  }, [accountGeneration, spaceId, task]);

  useEffect(() => {
    void load();
    return () => { request.current += 1; };
  }, [load]);

  return <ContactsDialog title={task.title || t('rendererNext.spaces.untitledTask')}
    initialFocus="[data-workspace-action='close-task-history']" onClose={onClose}
    footer={<WorkspaceAction label={t('common.close')} marker="close-task-history" onClick={onClose} />}>
    {busy && <p role="status">{t('rendererNext.spaces.tasksLoading')}</p>}
    {error && <div role="alert">{t('rendererNext.spaces.tasksFailed')}
      <WorkspaceAction label={t('rendererNext.retry')} marker="retry-task-history" onClick={() => void load(failedBefore.current)} />
    </div>}
    {!error && next !== null && <WorkspaceAction label={t('common.load_more')} marker="task-history-more" disabled={busy}
      onClick={() => void load(next)} />}
    {!error && !busy && !messages.length && <p className="section-empty">{t('rendererNext.spaces.taskHistoryEmpty')}</p>}
    <div className="workspace-task-history">
      {messages.map(message => <article key={message.id}>
        <p><strong>{message.from === 'user' ? t('rendererNext.roleUser') : message.from}</strong>
          {' · '}{new Date(message.ts).toLocaleString()}</p>
        <div className="workspace-space-summary">{message.text}</div>
      </article>)}
    </div>
  </ContactsDialog>;
}

export function WorkspaceAssetDetails({ asset, onClose, t }: { asset: WorkspaceAsset; onClose: () => void; t: T }) {
  return <ContactsDialog title={asset.title} description={t('ws.asset_type.' + asset.type, asset.type)}
    initialFocus="[data-workspace-action='close-space-asset']" onClose={onClose}
    footer={<WorkspaceAction label={t('common.close')} marker="close-space-asset" onClick={onClose} />}>
    <p className="workspace-space-summary">{asset.statement}</p>
    {asset.version && <p className="section-empty">{t('ws.version', undefined, { version: asset.version })}</p>}
  </ContactsDialog>;
}

export function WorkspaceStartTask({ spaceId, accountGeneration, onStartTask, onClose, t }: {
  spaceId: string; accountGeneration: Account; onStartTask: (assistantId: string, spaceId: string) => Promise<void>;
  onClose: () => void; t: T;
}) {
  const inputId = useId();
  const [assistants, setAssistants] = useState<Awaited<ReturnType<typeof listWorkspaceAssistants>>>([]);
  const [loading, setLoading] = useState(true);
  const [unavailable, setUnavailable] = useState(false);
  const [selection, setSelection] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const request = useRef(0);
  const start = useRef(false);
  const choice = assistants.some(assistant => assistant.id === selection)
    ? selection : assistants.length === 1 ? assistants[0].id : '';

  const load = useCallback(async () => {
    const serial = ++request.current;
    const account = accountGeneration.current;
    const current = () => serial === request.current && account === accountGeneration.current;
    setLoading(true);
    setUnavailable(false);
    try {
      const next = await listWorkspaceAssistants(spaceId);
      if (current()) setAssistants(next);
    } catch {
      if (current()) setUnavailable(true);
    } finally {
      if (current()) setLoading(false);
    }
  }, [accountGeneration, spaceId]);

  useEffect(() => {
    void load();
    return () => { request.current += 1; };
  }, [load]);

  async function begin() {
    if (!choice || loading || unavailable || start.current) return;
    const account = accountGeneration.current;
    const serial = request.current;
    start.current = true;
    setBusy(true);
    setError('');
    try {
      await onStartTask(choice, spaceId);
    } catch (cause) {
      if (account === accountGeneration.current && serial === request.current) {
        setError(cause instanceof Error ? cause.message : String(cause));
      }
    } finally {
      start.current = false;
      if (account === accountGeneration.current && serial === request.current) setBusy(false);
    }
  }

  return <ContactsDialog title={t('rendererNext.spaces.startTask')} initialFocus="[data-workspace-action='close-space-start']"
    onClose={() => { if (!start.current) onClose(); }} footer={<>
      <WorkspaceAction label={t('common.cancel')} marker="close-space-start" disabled={busy} onClick={onClose} />
      <WorkspaceAction label={t('rendererNext.spaces.startTask')} marker="start-space-task-confirm" role="primary"
        disabled={!choice || busy || loading || unavailable} onClick={() => void begin()} />
    </>}>
    {loading && <p role="status">{t('common.loading')}</p>}
    {unavailable && <div role="alert">{t('rendererNext.spaces.detailFailed')}
      <WorkspaceAction label={t('rendererNext.retry')} marker="retry-space-assistants" onClick={() => void load()} />
    </div>}
    {!loading && !unavailable && (!assistants.length ? <p className="section-empty">{t('rendererNext.spaces.noTaskAssistants')}</p>
      : <WorkspaceSelect id={inputId} name="assistant" label={t('rendererNext.selectAssistant')} value={choice}
        options={[{ value: '', label: t('rendererNext.selectAssistant') },
          ...assistants.map(assistant => ({ value: assistant.id, label: assistant.name }))]} onChange={setSelection}
        attrs={{ 'data-workspace-task-assistant': '' }} />)}
    {error && <p className="plugin-install-error" role="alert">{error}</p>}
  </ContactsDialog>;
}
