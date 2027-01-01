import { useCallback, useEffect, useState } from 'react';
import { decideWake, pendingWakes, type BoardTask, type WakeRow } from '../api/runCenter';
import type { useI18n } from '../i18n';
import { ContactsDialog } from './ContactsDialog';
import { Icon } from './Icon';
import { Button } from './SharedFormControls';
import { useLatestRequest } from './useLatestRequest';

type T = ReturnType<typeof useI18n>['t'];
type Decision = 'approve' | 'reject';

function wakeSourceLabel(source: string): string {
  const map: Record<string, string> = {
    ui_select: '手动触发',
    a2a: '协作请求',
    schedule: '定时触发',
    channel: '外部消息',
  };
  return map[source] || source;
}

export function WakeApprovals({ t, tasks, accountGeneration, openTask, onDecision, onCountChange }: {
  t: T;
  tasks: BoardTask[];
  accountGeneration: { current: number };
  openTask: (id: string) => void;
  onDecision: () => void;
  onCountChange?: (count: number) => void;
}) {
  const [rows, setRows] = useState<WakeRow[]>([]);
  const [confirmation, setConfirmation] = useState<{ row: WakeRow; decision: Decision }>();
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const [failed, setFailed] = useState(false);
  const req = useLatestRequest(accountGeneration);

  const refresh = useCallback(async () => {
    const isCurrent = req.begin();
    try {
      const next = await pendingWakes();
      if (!isCurrent()) return;
      setRows(next);
      onCountChange?.(next.length);
      setFailed(false);
    } catch {
      if (isCurrent()) {
        setRows([]);
        onCountChange?.(0);
        setFailed(true);
      }
    }
  }, [onCountChange, req]);

  useEffect(() => {
    void refresh();
    const onVisible = () => { if (document.visibilityState === 'visible') void refresh(); };
    document.addEventListener('visibilitychange', onVisible);
    return () => document.removeEventListener('visibilitychange', onVisible);
  }, [refresh]);

  async function submit(row: WakeRow, decision: Decision) {
    if (busy) return;
    const account = accountGeneration.current;
    setBusy(true);
    setNotice('');
    try {
      const active = await pendingWakes();
      if (!req.isAlive(account)) return;
      if (!active.some(item => item.id === row.id && item.updated_at === row.updated_at)) {
        setNotice('p3394.wake.stale');
        return;
      }
      await decideWake(row, decision);
      if (!req.isAlive(account)) return;
      setNotice(decision === 'approve' ? 'dashboard.control_decided_approve' : 'dashboard.control_decided_reject');
      onDecision();
    } catch {
      if (req.isAlive(account)) setNotice('p3394.wake.failed');
    } finally {
      if (req.isAlive(account)) {
        setBusy(false);
        setConfirmation(undefined);
        void refresh();
      }
    }
  }

  if (!rows.length && !failed && !notice && !confirmation) return null;

  return (
    <div className="rc-wakes" aria-label={t('p3394.wake.title', '等待确认的请求')}>
      {failed && (
        <div className="rc-wake-alert" role="alert">
          <Icon name="warning" />
          <span>{t('p3394.wake.failed', '读取待确认请求失败')}</span>
          <Button size="sm" role="ghost" label={t('common.refresh', '刷新')} onClick={() => void refresh()} />
        </div>
      )}
      {notice && (
        <div className="rc-wake-notice" role="status" data-wake-notice>
          <span>{t(notice)}</span>
          <button type="button" className="rc-icon-x" aria-label="关闭提示" onClick={() => setNotice('')}>
            <Icon name="x" />
          </button>
        </div>
      )}
      {rows.map(row => {
        const task = tasks.find(item => item.taskId === row.task_id && item.conversationId === row.conversation_id);
        return (
          <article key={row.id} className="rc-confirm-row" data-wake-row={row.id}>
            <div className="rc-confirm-copy">
              <div className="rc-confirm-title-line">
                <span className="rc-status-dot" data-tone="attention" aria-hidden="true" />
                <strong>{row.objective || `${row.agent_name || row.agent_id} 请求启动任务`}</strong>
              </div>
              <span className="rc-confirm-meta">
                {row.agent_name || row.agent_id} · {wakeSourceLabel(row.source)} · 请求启动执行
              </span>
            </div>
            <div className="rc-confirm-actions">
              {task && (
                <Button
                  size="sm"
                  role="ghost"
                  label={t('run_center.run_detail', '详情')}
                  attrs={{ 'data-wake-task': task.taskId }}
                  onClick={() => openTask(task.taskId)}
                />
              )}
              <Button
                size="sm"
                role="secondary"
                disabled={busy}
                label={t('p3394.wake.reject', '拒绝')}
                attrs={{ 'data-wake-action': 'reject' }}
                onClick={() => setConfirmation({ row, decision: 'reject' })}
              />
              <Button
                size="sm"
                role="primary"
                disabled={busy}
                label={t('p3394.wake.approve', '批准')}
                attrs={{ 'data-wake-action': 'approve' }}
                onClick={() => setConfirmation({ row, decision: 'approve' })}
              />
            </div>
          </article>
        );
      })}
      {confirmation && (
        <ContactsDialog
          title={t('p3394.wake.title', '确认操作')}
          initialFocus="[data-wake-cancel]"
          description={t(confirmation.decision === 'reject' ? 'dashboard.control_reject_confirm' : 'p3394.wake.scope')}
          onClose={() => { if (!busy) setConfirmation(undefined); }}
          footer={<>
            <Button
              label={t('common.cancel', '取消')}
              attrs={{ 'data-wake-cancel': '' }}
              disabled={busy}
              onClick={() => setConfirmation(undefined)}
            />
            <Button
              label={t(confirmation.decision === 'approve' ? 'p3394.wake.approve' : 'p3394.wake.reject')}
              role={confirmation.decision === 'approve' ? 'primary' : 'danger'}
              attrs={{ 'data-wake-confirm': '' }}
              loading={busy}
              disabled={busy}
              onClick={() => void submit(confirmation.row, confirmation.decision)}
            />
          </>}
        >
          <strong>{confirmation.row.agent_name || confirmation.row.agent_id}</strong>
          <p>{confirmation.row.objective}</p>
          <small>{wakeSourceLabel(confirmation.row.source)}</small>
        </ContactsDialog>
      )}
    </div>
  );
}
