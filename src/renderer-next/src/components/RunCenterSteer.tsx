import { Field } from './SharedFormControls';
import { useEffect, useId, useRef, useState } from 'react';
import {
  readRuntimeSteerStatus, submitRuntimeSteer,
  type RuntimeSteerReceipt, type RuntimeSteerStatus,
} from '../api/runtimeSteering';
import type { RunCenterTask } from '../api/runCenter';
import type { useI18n } from '../i18n';
import { BotDetailAction } from './BotDetailArtifacts';
import './run-center-steer.css';

type T = ReturnType<typeof useI18n>['t'];
type Entry = { requestId: string; content: string; status: RuntimeSteerStatus };
function errorCode(cause: unknown): string {
  return String((cause as { code?: unknown } | undefined)?.code || '');
}

function errorText(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

function statusLabel(t: T, status: RuntimeSteerStatus): string {
  if (status === 'consumed') return t('rendererNext.runCenter.steerConsumed', '已并入本轮');
  if (status === 'unconsumed') return t('rendererNext.runCenter.steerUnconsumed', '未消费（任务已结束）');
  return t('rendererNext.runCenter.steerAccepted', '已接收，等待并入本轮');
}

function steerError(t: T, cause: unknown): string {
  const code = errorCode(cause);
  if (code === 'steer_task_not_running') return t('rendererNext.runCenter.steerTaskEnded', '原任务已结束或不在运行中；未改动原任务。');
  if (code === 'steer_account_changed') return t('rendererNext.runCenter.steerAccountChanged', '账号已切换；未提交，原任务保持不变。');
  if (code === 'steer_space_changed') return t('rendererNext.runCenter.steerSpaceChanged', '任务所在空间已变化；未提交，原任务保持不变。');
  if (code === 'steer_conversation_unavailable') return t('rendererNext.runCenter.steerConversationUnavailable', '原会话不可用；未提交。');
  if (code === 'steer_request_conflict') return t('rendererNext.runCenter.steerRequestConflict', '相同提交标识的内容不一致，已拒绝。');
  if (code === 'steer_not_delivered') return t('rendererNext.runCenter.steerNotDelivered', 'Runtime 未接收这条指令；原任务保持不变。');
  if (code === 'steer_content_invalid') return t('rendererNext.runCenter.steerContentInvalid', '指令为空或过长。');
  return errorText(cause) || t('rendererNext.runCenter.steerFailed', '追加指令没有提交。');
}

export function RunCenterSteer({ t, task, active, accountGeneration }: {
  t: T;
  task: RunCenterTask;
  active: boolean;
  accountGeneration: { current: number };
}) {
  const [entries, setEntries] = useState<Entry[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [loaded, setLoaded] = useState(false);
  const mounted = useRef(false);
  const pollToken = useRef(0);
  const pendingRequest = useRef<{ content: string; requestId: string } | null>(null);
  const sending = useRef(false);
  const inputId = useId();
  const inputHost = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; pollToken.current += 1; };
  }, []);

  useEffect(() => {
    if (task.runtimeKind !== 'cogseed-native') return;
    let active = true;
    const account = accountGeneration.current;
    readRuntimeSteerStatus(task.taskId).then(report => {
      if (!active || account !== accountGeneration.current || !mounted.current) return;
      setEntries(previous => {
        const byRequest = new Map(previous.map(entry => [entry.requestId, entry]));
        const merged = report.steers.map(row => {
          const local = byRequest.get(row.requestId);
          byRequest.delete(row.requestId);
          return {
            requestId: row.requestId,
            content: local?.content ?? '',
            status: local?.status === 'consumed' ? 'consumed' as const
              : (local?.status === 'unconsumed' && row.status === 'accepted' ? 'unconsumed' as const : row.status),
          };
        });
        return [...merged, ...byRequest.values()];
      });
      setLoaded(true);
    }).catch(() => {
      if (active && account === accountGeneration.current && mounted.current) setLoaded(true);
    });
    return () => { active = false; };
  }, [accountGeneration, task.runtimeKind, task.taskId]);

  const pending = entries.filter(entry => entry.status === 'accepted').map(entry => entry.requestId);
  const pendingKey = pending.join(',');

  useEffect(() => {
    if (!pendingKey) return;
    const account = accountGeneration.current;
    const token = ++pollToken.current;
    let timer: ReturnType<typeof setInterval> | undefined;
    const poll = async () => {
      if (!mounted.current || account !== accountGeneration.current || pollToken.current !== token) return;
      try {
        const report = await readRuntimeSteerStatus(task.taskId, pendingKey.split(','));
        if (!mounted.current || account !== accountGeneration.current || pollToken.current !== token) return;
        setEntries(previous => previous.map(entry => {
          const update = report.steers.find(row => row.requestId === entry.requestId);
          return update ? { ...entry, status: update.status } : entry;
        }));
      } catch {
        // A failed status read leaves the accepted record visible; the next
        // poll retries. It must never turn accepted into consumed by guess.
      }
    };
    void poll();
    timer = setInterval(() => void poll(), 1_200);
    return () => { if (timer) clearInterval(timer); };
  }, [accountGeneration, pendingKey, task.taskId]);

  if (task.runtimeKind !== 'cogseed-native') return null;
  if (!active && !loaded) return null;
  if (!active && loaded && !entries.length) return null;

  const submit = async () => {
    if (sending.current) return;
    const field = inputHost.current?.querySelector('textarea');
    const content = field?.value.trim();
    if (!content) {
      setError(t('rendererNext.runCenter.steerContentInvalid', '指令为空或过长。'));
      return;
    }
    if (content.length > 4_000) {
      setError(t('rendererNext.runCenter.steerContentInvalid', '指令为空或过长。'));
      return;
    }
    const account = accountGeneration.current;
    const requestId = pendingRequest.current?.content === content
      ? pendingRequest.current.requestId
      : `req-steer-${crypto.randomUUID()}`;
    pendingRequest.current = { content, requestId };
    sending.current = true;
    setBusy(true);
    setError('');
    try {
      const receipt: RuntimeSteerReceipt = await submitRuntimeSteer(task.taskId, content, requestId);
      if (!mounted.current || account !== accountGeneration.current) return;
      setEntries(previous => [...previous, { requestId, content, status: receipt.status }]);
      if (field) field.value = '';
      pendingRequest.current = null;
    } catch (cause) {
      if (mounted.current && account === accountGeneration.current) setError(steerError(t, cause));
    } finally {
      sending.current = false;
      if (mounted.current && account === accountGeneration.current) setBusy(false);
    }
  };

  return <section className="run-center-steer" data-run-center-steer
    aria-label={t('rendererNext.runCenter.steerTitle', '运行中追加指令')}>
    <div className="run-center-steer-head">
      <strong>{t('rendererNext.runCenter.steerTitle', '运行中追加指令')}</strong>
      <span>{t('rendererNext.runCenter.steerHint', '只追加到当前任务；不新建任务，不重启运行。')}</span>
    </div>
    {active ? <fieldset className="run-center-steer-fieldset" disabled={busy}>
      <label htmlFor={inputId} className="run-center-steer-field">
        <span>{t('rendererNext.runCenter.steerLabel', '补充要求')}</span>
        <span ref={inputHost}><Field id={inputId} kind="textarea" placeholder={t('rendererNext.runCenter.steerPlaceholder')}
          attrs={{ rows: 3, maxlength: 4_000, 'data-run-center-steer-input': '' }} /></span>
      </label>
      <div className="run-center-steer-actions">
        <BotDetailAction label={busy ? t('rendererNext.runCenter.steerSending') : t('rendererNext.runCenter.steerSubmit')}
          disabled={busy} loading={busy} attrs={{ 'data-run-center-steer-submit': '' }} onClick={() => void submit()} />
        {pending.length > 0 && <span className="run-center-steer-count">{t('rendererNext.runCenter.steerPendingCount', '{count} 条等待并入', { count: pending.length })}</span>}
      </div>
    </fieldset> : <p className="run-center-steer-inactive" data-run-center-steer-inactive>
      {t('rendererNext.runCenter.steerInactive', '任务已结束；未消费的指令不会自动重放。')}
    </p>}
    {error && <p className="plugin-install-error" role="alert" data-run-center-steer-error>{error}</p>}
    {entries.length > 0 && <ul className="run-center-steer-list" data-run-center-steer-history>
      {entries.map(entry => <li key={entry.requestId} data-run-center-steer-request={entry.requestId}
        data-run-center-steer-status={entry.status}>
        <span className="run-center-steer-status">{statusLabel(t, entry.status)}</span>
        <span className="run-center-steer-copy">{entry.content
          || t('rendererNext.runCenter.steerSubmittedContent', '已提交的补充要求')}</span>
      </li>)}
    </ul>}
  </section>;
}
