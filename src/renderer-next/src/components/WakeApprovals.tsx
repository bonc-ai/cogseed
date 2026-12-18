import { useCallback, useEffect, useRef, useState } from 'react';
import { decideWake, pendingWakes, type BoardTask, type WakeRow } from '../api/runCenter';
import type { useI18n } from '../i18n';
import { ContactsDialog } from './ContactsDialog';
import { Button } from './SharedFormControls';

type T = ReturnType<typeof useI18n>['t'];
type Decision = 'approve' | 'reject';
const sameRequest = (a: WakeRow, b: WakeRow) => a.id === b.id && a.conversation_id === b.conversation_id
  && a.agent_id === b.agent_id && a.task_id === b.task_id && a.updated_at === b.updated_at && a.objective === b.objective;

export function WakeApprovals({ t, tasks, accountGeneration, openTask, onDecision }: {
  t: T; tasks: BoardTask[]; accountGeneration: { current: number };
  openTask: (id: string) => void; onDecision: () => void;
}) {
  const [rows, setRows] = useState<WakeRow[]>([]);
  const [confirmation, setConfirmation] = useState<{ row: WakeRow; decision: Decision }>();
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const [failed, setFailed] = useState(false);
  const version = useRef(0);
  const locked = useRef(false);
  const owner = useRef(accountGeneration.current);
  const current = useCallback((id: number) => id === version.current && owner.current === accountGeneration.current, [accountGeneration]);
  const refresh = useCallback(async () => {
    if (locked.current || owner.current !== accountGeneration.current) return;
    const id = ++version.current;
    try {
      const next = await pendingWakes();
      if (!current(id)) return;
      setRows(next);
      setFailed(false);
    } catch {
      if (current(id)) { setRows([]); setFailed(true); }
    }
  }, [current, accountGeneration]);
  useEffect(() => {
    const visible = () => { if (document.visibilityState === 'visible') void refresh(); };
    void refresh();
    const timer = window.setInterval(visible, 30000);
    document.addEventListener('visibilitychange', visible);
    return () => {
      ++version.current;
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', visible);
    };
  }, [refresh]);

  async function submit(row: WakeRow, decision: Decision) {
    if (locked.current || owner.current !== accountGeneration.current) return;
    locked.current = true;
    const id = ++version.current;
    setBusy(true);
    setNotice('');
    try {
      const active = await pendingWakes();
      if (!current(id)) return;
      if (!active.some(item => sameRequest(row, item))) {
        setNotice('p3394.wake.stale');
        return;
      }
      await decideWake(row, decision);
      if (!current(id)) return;
      setNotice(decision === 'approve' ? 'dashboard.control_decided_approve' : 'dashboard.control_decided_reject');
      onDecision();
    } catch {
      if (current(id)) setNotice('p3394.wake.failed');
    } finally {
      locked.current = false;
      if (current(id)) {
        setBusy(false);
        setConfirmation(undefined);
        void refresh();
      }
    }
  }

  if (!rows.length && !failed && !notice && !confirmation) return null;
  return <section className="run-wakes" aria-label={t('p3394.wake.title')}>
    {failed && <div role="alert">{t('p3394.wake.failed')} <Button size="sm" label={t('common.refresh')} onClick={() => void refresh()} /></div>}
    {notice && <div role="status" data-wake-notice>{t(notice)}</div>}
    {rows.map(row => {
      const task = tasks.find(item => item.taskId === row.task_id && item.conversationId === row.conversation_id);
      return <article key={row.id} data-wake-row={row.id}>
        <strong>{t('p3394.wake.pending_short', undefined, { name: row.agent_name || row.agent_id })}</strong>
        <p>{row.objective}</p>
        <small>{t('dashboard.control_source')} · {row.source} · {row.conversation_id} · <time dateTime={row.created_at}>{new Date(row.created_at).toLocaleString()}</time></small>
        <div className="plugin-header-actions">
          {task && <Button size="sm" label={t('run_center.run_detail')} onClick={() => openTask(task.taskId)} attrs={{ 'data-wake-task': task.taskId }} />}
          {(['reject', 'approve'] as const).map(decision => <Button key={decision} size="sm"
            role={decision === 'approve' ? 'primary' : 'secondary'} disabled={busy}
            label={t(decision === 'approve' ? 'p3394.wake.approve' : 'p3394.wake.reject')}
            attrs={{ 'data-wake-action': decision }} onClick={() => setConfirmation({ row, decision })} />)}
        </div>
      </article>;
    })}
    {confirmation && <ContactsDialog title={t('p3394.wake.title')} initialFocus="[data-wake-cancel]"
      description={t(confirmation.decision === 'reject' ? 'dashboard.control_reject_confirm' : 'p3394.wake.scope')}
      onClose={() => { if (!busy) setConfirmation(undefined); }}
      footer={<>
        <Button label={t('common.cancel')} attrs={{ 'data-wake-cancel': '' }} disabled={busy} onClick={() => setConfirmation(undefined)} />
        <Button label={t(confirmation.decision === 'approve' ? 'p3394.wake.approve' : 'p3394.wake.reject')}
          role={confirmation.decision === 'approve' ? 'primary' : 'danger'} attrs={{ 'data-wake-confirm': '' }}
          loading={busy} disabled={busy} onClick={() => void submit(confirmation.row, confirmation.decision)} />
      </>}>
      <strong>{confirmation.row.agent_name || confirmation.row.agent_id}</strong>
      <p>{confirmation.row.objective}</p>
      <small>{confirmation.row.conversation_id} · {confirmation.row.source}</small>
    </ContactsDialog>}
  </section>;
}
