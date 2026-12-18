import { useCallback, useLayoutEffect, useRef, useState } from 'react';
import type { ThreadTask } from '../api/directory';
import { continuePersonalTask, readPersonalTaskContinuation } from '../api/continuation';
import type { PersonalBotThreadContinuationInput, PersonalBotThreadContinuationResult } from '../../../shared/personal-bot-thread-contract';
import type { useI18n } from '../i18n';
import { Icon } from './Icon';

type T = ReturnType<typeof useI18n>['t'];
type State = 'idle' | 'submitting' | 'accepted' | 'unconfirmed' | 'unavailable' | 'error';

const pendingByTask = new Map<string, PersonalBotThreadContinuationInput>();

export function clearTaskContinuations(): void {
  pendingByTask.clear();
}

interface Waiting {
  who?: string;
  taskId?: string;
  entry?: string;
  what?: string;
}

function waitingFor(task: ThreadTask): Waiting | null {
  const row = task as ThreadTask & { childWaitingFor?: Waiting; waitingFor?: Waiting };
  const direct = row.waitingFor?.who === 'user' && row.waitingFor.taskId === task.id ? row.waitingFor : null;
  const child = row.childWaitingFor?.who === 'user' ? row.childWaitingFor : null;
  return child || direct;
}

function canInlineContinue(task: ThreadTask): boolean {
  if (task.executionKind !== 'cogseed-native') return false;
  if (task.status !== 'waiting_user' && task.status !== 'recoverable') return false;
  const waiting = waitingFor(task);
  return !(waiting && (waiting.entry === 'native-form' || waiting.entry === 'review-gate' || waiting.what === 'form'));
}

function reasonLabel(t: T, reason: string): string {
  const labels: Record<string, string> = {
    invalid_request: '请求内容不完整。',
    source_unavailable: '原任务来源已不可用。',
    scope_conflict: '原任务空间或助手的读取范围已变化。',
    task_not_resumable: '原任务当前不可续办。',
    confirmation_required: '该任务需要原确认表单。',
    confirmation_unavailable: '原确认表单已不可用。',
    request_conflict: '同一请求 ID 的内容已发生变化。',
    receipt_unavailable: '暂未找到接受回执。',
  };
  return t(`composer.continue_reason.${reason}`, labels[reason] || reason);
}

function newRequestId(): string {
  return `req-continue-${crypto.randomUUID()}`;
}

function acceptedContinuation(result: PersonalBotThreadContinuationResult, payload: PersonalBotThreadContinuationInput): boolean {
  return result.action === 'native-resume' && result.accepted
    && result.requestId === payload.requestId && result.taskId === payload.taskId
    && result.cid === payload.cid && result.runId === payload.runId
    && result.assistantId === payload.assistantId && result.spaceId === payload.spaceId
    && result.projectId === payload.projectId;
}

export function TaskContinuation({ task, assistantId, statusLabel, sourceLabel, t, accountGeneration, onAccepted }: {
  task: ThreadTask;
  assistantId: string;
  statusLabel: string;
  sourceLabel: string;
  t: T;
  accountGeneration: { current: number };
  onAccepted: () => void;
}) {
  const eligible = canInlineContinue(task);
  const [pending, setPending] = useState(() => pendingByTask.get(task.id) ?? null);
  const [content, setContent] = useState(pending?.content ?? '');
  const [state, setState] = useState<State>(pending ? 'unconfirmed' : 'idle');
  const [error, setError] = useState('');
  const lock = useRef(false);
  const mounted = useRef(true);
  const refreshRef = useRef(onAccepted);
  useLayoutEffect(() => { refreshRef.current = onAccepted; }, [onAccepted]);

  useLayoutEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  const accept = useCallback(() => {
    pendingByTask.delete(task.id);
    setPending(null);
    setContent('');
    setState('accepted');
    setError('');
    refreshRef.current();
  }, [task.id]);

  const makePayload = useCallback((text: string, requestId: string): PersonalBotThreadContinuationInput => ({
    requestId,
    taskId: task.id,
    ...(task.runId ? { runId: task.runId } : {}),
    cid: task.cid,
    assistantId,
    spaceId: task.spaceId,
    projectId: task.projectId ?? null,
    content: text,
  }), [assistantId, task.cid, task.id, task.projectId, task.runId, task.spaceId]);

  const submit = useCallback(async () => {
    if (!eligible || lock.current || pending) return;
    const text = content.trim();
    if (!text) return;
    const account = accountGeneration.current;
    const payload = makePayload(text, newRequestId());
    lock.current = true;
    setState('submitting');
    setError('');
    setPending(payload);
    pendingByTask.set(task.id, payload);
    try {
      const result = await continuePersonalTask(payload);
      if (!mounted.current || account !== accountGeneration.current) return;
      if (acceptedContinuation(result, payload)) {
        accept();
        return;
      }
      if (result.action === 'unavailable') {
        if (result.reason !== 'receipt_unavailable') {
          pendingByTask.delete(task.id);
          setPending(null);
          setState('unavailable');
          setError(reasonLabel(t, result.reason));
          return;
        }
        setState('unconfirmed');
        setError(reasonLabel(t, 'receipt_unavailable'));
        return;
      }
      setState('unconfirmed');
      setError(t('composer.continue_unconfirmed', '尚未收到接受回执；可查询原回执，不会重复创建任务。'));
    } catch (cause) {
      if (mounted.current && account === accountGeneration.current) {
        setState('error');
        setError(cause instanceof Error ? cause.message : String(cause));
      }
    } finally {
      if (mounted.current && account === accountGeneration.current) lock.current = false;
    }
  }, [accept, accountGeneration, content, eligible, makePayload, pending, t, task.id]);

  const query = useCallback(async () => {
    if (!pending || lock.current) return;
    const account = accountGeneration.current;
    lock.current = true;
    setState('submitting');
    setError('');
    try {
      const result: PersonalBotThreadContinuationResult = await readPersonalTaskContinuation(pending);
      if (!mounted.current || account !== accountGeneration.current) return;
      if (acceptedContinuation(result, pending)) {
        accept();
        return;
      }
      if (result.action === 'unavailable') {
        if (result.reason !== 'receipt_unavailable') {
          pendingByTask.delete(task.id);
          setPending(null);
          setState('unavailable');
          setError(reasonLabel(t, result.reason));
          return;
        }
        setState('unconfirmed');
        setError(reasonLabel(t, 'receipt_unavailable'));
        return;
      }
      setState('unconfirmed');
      setError(t('composer.continue_unconfirmed', '尚未收到接受回执；可查询原回执，不会重复创建任务。'));
    } catch (cause) {
      if (mounted.current && account === accountGeneration.current) {
        setState('error');
        setError(cause instanceof Error ? cause.message : String(cause));
      }
    } finally {
      if (mounted.current && account === accountGeneration.current) lock.current = false;
    }
  }, [accept, accountGeneration, pending, t, task.id]);

  if (!eligible && !pending) return null;

  return (
    <section className="task-continuation" data-task-continuation={task.id}
      aria-label={t('composer.continue_title', '继续任务')}>
      <div className="task-continuation-head">
        <strong>{task.title || t('personal_bot.root_task', '任务')}</strong>
        <span className="task-status">{statusLabel}</span>
      </div>
      <p className="task-source">{t('rendererNext.taskSource', '来源')} · {sourceLabel}</p>
      <label className="sr-only" htmlFor={`task-continuation-input-${task.id}`}>{t('composer.continue_placeholder', '输入续办内容')}</label>
      <textarea id={`task-continuation-input-${task.id}`} data-task-continuation-input
        value={content} onChange={(event) => { setContent(event.target.value); setError(''); }}
        placeholder={t('composer.continue_placeholder', '输入续办内容')}
        rows={2} disabled={state === 'submitting' || Boolean(pending)} />
      <div className="task-continuation-actions">
        <button type="button" className="primary-button" data-task-continuation-submit
          disabled={!eligible || state === 'submitting' || Boolean(pending) || !content.trim()} onClick={() => void submit()}>
          {state === 'submitting' && !pending ? t('composer.continue_submitting', '正在提交…') : t('composer.continue', '继续任务')}
        </button>
        {pending && <button type="button" className="text-button" data-task-continuation-query
          disabled={state === 'submitting'} onClick={() => void query()}>
          {t('composer.continue_query', '查询原回执')}
        </button>}
      </div>
      <div aria-live="polite">
        {state === 'accepted' && <p className="task-continuation-ok" role="status" data-task-continuation-status="accepted">{t('composer.continue_accepted', '已接受，正在刷新任务和时间线。')}</p>}
        {state === 'unconfirmed' && <p className="task-continuation-error" role="alert" data-task-continuation-status="unconfirmed">
          {error || t('composer.continue_unconfirmed', '尚未收到接受回执；可查询原回执，不会重复创建任务。')}
        </p>}
        {state === 'unavailable' && <p className="task-continuation-error" role="alert" data-task-continuation-status="unavailable">{error}</p>}
        {state === 'error' && <p className="task-continuation-error" role="alert" data-task-continuation-status="error">{error}</p>}
        {state === 'submitting' && pending && <p className="task-continuation-ok" role="status">{t('composer.continue_waiting', '正在等待接受回执…')}</p>}
      </div>
    </section>
  );
}
