import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { actOnRunCenterCollaboration, readRunCenterCollaboration, runCenterTaskTitle, type BoardTask, type RunCenterCollaboration as Snapshot, type RunCenterCollaborationAction } from '../api/runCenter';
import type { useI18n } from '../i18n';
import { Icon } from './Icon';

type T = ReturnType<typeof useI18n>['t'];

export function RunCenterCollaboration({ t, accountGeneration, tasks, loading, error, onRefresh }: {
  t: T;
  accountGeneration: { current: number };
  tasks: BoardTask[];
  loading: boolean;
  error: string;
  onRefresh: () => Promise<void>;
}) {
  const [search, setSearch] = useState('');
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const detailRef = useRef<HTMLElement>(null);
  const runs = useMemo(() => tasks.filter(task => !task.parentTaskId && task.column !== 'archived'
    && ((task.participantCount ?? 0) >= 2 || task.executionKind === 'group-chat' || task.conversationMode === 'group')), [tasks]);
  const selection = runs.find(task => selectedId === task.taskId);
  const query = search.trim().toLocaleLowerCase();
  const visibleRuns = runs.filter(task => [runCenterTaskTitle(task, t), task.taskId].some(value => value.toLocaleLowerCase().includes(query)));

  function openRun(taskId: string) {
    setSelectedId(taskId);
    requestAnimationFrame(() => detailRef.current?.focus());
  }

  function closeRun() {
    setSelectedId(null);
    requestAnimationFrame(() => {
      const items = listRef.current?.querySelectorAll<HTMLButtonElement>('[data-run-center-collaboration-task]');
      const previous = Array.from(items ?? []).find(item => item.dataset.runCenterCollaborationTask === selectedId);
      (previous ?? listRef.current?.querySelector<HTMLInputElement>('input'))?.focus();
    });
  }

  return (
    <>
      <header className="plugin-header">
        <h2>{t('run_center.view_collaboration', '协作')}</h2>
        <button type="button" className="icon-button" disabled={loading} data-run-center-collaboration-refresh
          aria-label={t('common.refresh', '刷新')} title={t('common.refresh', '刷新')}
          onClick={() => { void onRefresh(); }}>
          <Icon name="refresh" />
        </button>
      </header>
      {loading && !runs.length && <p className="state-row" role="status"><Icon name="loader" />{t('rendererNext.runCenter.loading', '正在读取运行中心…')}</p>}
      {error && <p className="plugin-install-error" role="alert">{t('run_center.load_failed', '读取运行中心失败')} · {error}</p>}
      {!error && !loading && !runs.length && <div className="empty-thread">
        <Icon name="activity" /><h3>{t('run_center.collaboration_empty', '暂无协作运行')}</h3>
      </div>}
      {runs.length > 0 && <div className="run-center-layout run-center-collaboration-layout" data-selection={Boolean(selection)}>
        <div ref={listRef} className="run-center-list">
          <div className="run-center-toolbar">
            <input type="search" value={search} onChange={event => setSearch(event.target.value)}
              aria-label={t('run_center.search_placeholder', '搜索运行')} placeholder={t('run_center.search_placeholder', '搜索运行')} />
          </div>
          {visibleRuns.map(task => <button key={task.taskId} type="button" className="run-center-task"
            data-run-center-collaboration-task={task.taskId} aria-current={task.taskId === selectedId || undefined}
            onClick={() => openRun(task.taskId)}>
            <span className="run-center-task-title">{runCenterTaskTitle(task, t)}</span>
            <span className="run-center-task-meta">{t(`run_center.status_${task.status}`, task.status)}</span>
          </button>)}
          {!visibleRuns.length && <p className="section-empty">{t('run_center.no_matches', '没有匹配的运行记录')}</p>}
        </div>
        <section ref={detailRef} tabIndex={-1} className="run-center-detail plugin-detail"
          aria-label={t('run_center.collaboration_summary', '协作概览')}>
          {selection ? <>
            <button className="text-button run-center-back" type="button" onClick={closeRun}>{t('run_center.back_to_runs', '返回运行队列')}</button>
            <h3>{runCenterTaskTitle(selection, t)}</h3>
            <CollaborationDetail key={selection.taskId} task={selection} t={t} accountGeneration={accountGeneration} onRefresh={onRefresh} />
          </> : <p className="section-empty">{t('run_center.select_collaboration', '选择一条运行记录以查看协作情况')}</p>}
        </section>
      </div>}
    </>
  );
}

function CollaborationDetail({ task, t, accountGeneration, onRefresh }: {
  task: BoardTask;
  t: T;
  accountGeneration: { current: number };
  onRefresh: () => Promise<void>;
}) {
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null);
  const [loading, setLoading] = useState(true);
  const [reload, setReload] = useState(0);
  const [error, setError] = useState('');
  const [actionError, setActionError] = useState('');
  const [busy, setBusy] = useState('');
  const active = useRef(false);
  const actionInFlight = useRef(false);
  const { taskId, updatedAt } = task;

  useEffect(() => {
    active.current = true;
    return () => { active.current = false; };
  }, []);

  useEffect(() => {
    const account = accountGeneration.current;
    let current = true;
    setLoading(true);
    setError('');
    void readRunCenterCollaboration(taskId).then(next => {
      if (current && account === accountGeneration.current && !actionInFlight.current) setSnapshot(next);
    }).catch(cause => {
      if (current && account === accountGeneration.current) setError(cause instanceof Error ? cause.message : String(cause));
    }).finally(() => {
      if (current && account === accountGeneration.current) setLoading(false);
    });
    return () => { current = false; };
  }, [accountGeneration, reload, taskId, updatedAt]);

  async function applyAction(action: RunCenterCollaborationAction, id: string) {
    if (actionInFlight.current) return;
    const key = action.replaceAll('-', '_');
    if (['skip-step', 'reject-gate', 'dismiss-conflict'].includes(action)
      && !window.confirm(t(`run_center.${key}_confirm`))) return;
    const account = accountGeneration.current;
    actionInFlight.current = true;
    setBusy(`${action}:${id}`);
    setActionError('');
    try {
      const next = await actOnRunCenterCollaboration(taskId, action, id);
      if (active.current && account === accountGeneration.current) setSnapshot(next);
    } catch (cause) {
      if (active.current && account === accountGeneration.current) setActionError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      actionInFlight.current = false;
      if (active.current && account === accountGeneration.current) {
        setBusy('');
        setReload(value => value + 1);
        void onRefresh();
      }
    }
  }

  const status = (value: string) => <span className="plugin-status">{t(`run_center.status_${value}`, value)}</span>;
  function actionButton(action: RunCenterCollaborationAction, id: string) {
    if (!/^[A-Za-z0-9_-]+$/.test(id)) return null;
    return <button type="button" className="text-button" disabled={Boolean(busy) || loading || Boolean(error)}
      data-run-center-collaboration-action={action} data-run-center-collaboration-target={id}
      onClick={() => void applyAction(action, id)}>
      {busy === `${action}:${id}` ? t('run_center.action_working', '处理中…') : t(`run_center.${action.replaceAll('-', '_')}`, action)}
    </button>;
  }

  return (
    <>
      {loading && !snapshot && <p role="status" className="state-row"><Icon name="loader" />{t('run_center.loading_detail', '正在读取运行详情…')}</p>}
      {error && <div role="alert">
        <p className="plugin-install-error">{t('run_center.load_failed', '读取运行中心失败')} · {error}</p>
        <button type="button" className="text-button" onClick={() => setReload(value => value + 1)}>{t('rendererNext.retry', '重试')}</button>
      </div>}
      {actionError && <p className="plugin-install-error" role="alert">{actionError}</p>}
      {!loading && !error && !snapshot && <p className="section-empty">{t('run_center.collaboration_empty_title', '暂无协作流程记录')}</p>}
      {snapshot && <>
        <dl className="run-center-metrics" aria-label={t('run_center.collaboration_summary', '协作概览')}>
          <div><dt>{t('run_center.summary_agents', '智能体')}</dt><dd>{Math.max(snapshot.session.participantCount, task.participantCount ?? 0, snapshot.actors.length)}</dd></div>
          <div><dt>{t('run_center.summary_steps', '步骤')}</dt><dd>{snapshot.workflow.steps.length}</dd></div>
          <div><dt>{t('run_center.summary_gates', '关卡')}</dt><dd>{snapshot.reviews.length}</dd></div>
          <div><dt>{t('run_center.summary_conflicts', '冲突')}</dt><dd>{snapshot.conflicts.length}</dd></div>
        </dl>
        {snapshot.actors.length > 0 && <DetailSection title={t('run_center.team', '协作团队')}>
          {snapshot.actors.map(actor => <li key={actor.actorId} className="run-center-line">
            <div><strong>{actor.displayName || actor.actorId}</strong><span className="run-center-line-meta">{t(`run_center.actor_${actor.role}`, actor.role)}</span></div>
            {status(actor.status)}
          </li>)}
        </DetailSection>}
        {snapshot.workflow.steps.length > 0 && <DetailSection title={t('run_center.workflow', '工作流')}>
          {snapshot.workflow.steps.map((step, index) => {
            const canAct = step.actionable && (snapshot.task?.executionKind ?? task.executionKind) !== 'group-chat';
            return <li key={step.stepId || index} className="run-center-line">
              <div><strong>{step.titleKey ? t(step.titleKey, step.title) : step.title}</strong>
                <span className="run-center-line-meta">{t('run_center.attempt_count', '{count} 次尝试', { count: step.attemptCount })}</span>
              </div>
              {status(step.status)}
              {canAct && ['failed', 'skipped'].includes(step.status) && actionButton('retry-step', step.stepId)}
              {canAct && ['pending', 'blocked', 'failed'].includes(step.status) && actionButton('skip-step', step.stepId)}
            </li>;
          })}
        </DetailSection>}
        {snapshot.reviews.length > 0 && <DetailSection title={t('run_center.review_gates', '审查关卡')}>
          {snapshot.reviews.map(review => <li key={review.gateId} className="run-center-line">
            <div><strong>{review.name || t('run_center.review_gate', '审查关卡')}</strong>
              {review.reviewDecision && <span className="run-center-line-meta">{t(`run_center.review_decision_${review.reviewDecision}`, review.reviewDecision)}</span>}
            </div>
            {status(review.status)}
            {['needs_review', 'failed'].includes(review.status) && <>{actionButton('approve-gate', review.gateId)}{actionButton('reject-gate', review.gateId)}</>}
          </li>)}
        </DetailSection>}
        {snapshot.conflicts.length > 0 && <DetailSection title={t('run_center.conflicts', '协作冲突')}>
          {snapshot.conflicts.map(conflict => <li key={conflict.conflictId} className="run-center-line">
            <div><strong>{t(`run_center.conflict_type_${conflict.type}`, t('run_center.conflict', '协作冲突'))}</strong>
              <span className="run-center-line-meta">{t(`run_center.conflict_status_${conflict.status}`, conflict.status)}</span>
            </div>
            {!['resolved', 'dismissed'].includes(conflict.status) && actionButton('dismiss-conflict', conflict.conflictId)}
          </li>)}
        </DetailSection>}
        {snapshot.activity.length > 0 && <DetailSection title={t('run_center.collaboration_activity', '协作动态')}>
          {snapshot.activity.map(event => <li key={event.eventId} className="run-center-line">
            <div><strong>{t(`run_center.activity_${event.type}`, t('run_center.activity_unknown', '协作事件'))}</strong>
              <time dateTime={event.createdAt} className="run-center-line-meta">{new Date(event.createdAt).toLocaleString()}</time>
            </div>
          </li>)}
        </DetailSection>}
        {!snapshot.workflow.steps.length && !snapshot.reviews.length && !snapshot.conflicts.length && !snapshot.activity.length
          && <p className="section-empty">{t('run_center.collaboration_empty_title', '暂无协作流程记录')}</p>}
      </>}
    </>
  );
}

function DetailSection({ title, children }: { title: string; children: ReactNode }) {
  return <section className="run-center-section"><h4>{title}</h4><ul>{children}</ul></section>;
}
