import { useEffect, useRef, useState } from 'react';
import { listP3394ProtocolEvents, readTaskDelegation, type ProtocolEvent, type TaskDelegation } from '../api/p3394';
import type { useI18n } from '../i18n';

type ReadState<T> = { status: 'loading' | 'error' } | { status: 'ready'; value: T };

export function P3394ProtocolEvidence({ taskId, cid, spaceId, t, accountGeneration }: {
  taskId: string;
  cid: string;
  spaceId?: string;
  t: ReturnType<typeof useI18n>['t'];
  accountGeneration: { current: number };
}) {
  const [opened, setOpened] = useState(false);
  const [revision, setRevision] = useState(0);
  const [events, setEvents] = useState<ReadState<ProtocolEvent[]>>({ status: 'loading' });
  const [delegation, setDelegation] = useState<ReadState<TaskDelegation>>({ status: 'loading' });
  const request = useRef(0);

  useEffect(() => {
    if (!opened) return;
    const token = ++request.current;
    const generation = accountGeneration.current;
    const current = () => token === request.current && generation === accountGeneration.current;
    setEvents({ status: 'loading' });
    setDelegation({ status: 'loading' });
    void listP3394ProtocolEvents(cid, spaceId).then(
      value => { if (current()) setEvents({ status: 'ready', value }); },
      () => { if (current()) setEvents({ status: 'error' }); },
    );
    void readTaskDelegation(taskId).then(
      value => { if (current()) setDelegation({ status: 'ready', value }); },
      () => { if (current()) setDelegation({ status: 'error' }); },
    );
    return () => { request.current += 1; };
  }, [accountGeneration, cid, opened, revision, spaceId, taskId]);

  return <details data-run-center-protocol className="run-center-protocol" onToggle={event => {
    if (event.currentTarget.open) setOpened(true);
  }}>
    <summary>{t('rendererNext.p3394.protocolEvidence', 'P3394 协议与委派记录')}</summary>
    {opened && <>
      <button type="button" className="text-button" data-protocol-refresh
        disabled={events.status === 'loading' || delegation.status === 'loading'}
        onClick={() => setRevision(previous => previous + 1)}>
        {t('common.refresh', '刷新')}
      </button>
      <div data-run-center-delegation>
        <h4>{t('personal_bot.delegation_label', 'P3394 委派')}</h4>
        {delegation.status === 'loading' && <p role="status">{t('common.loading', '正在加载…')}</p>}
        {delegation.status === 'error' && <p role="alert">{t('rendererNext.p3394.delegationFailed', '无法读取委派记录')}</p>}
        {delegation.status === 'ready' && (delegation.value ? <dl className="plugin-facts">
          <dt>{t('rendererNext.p3394.peer', '对端')}</dt><dd>{delegation.value.peerId}</dd>
          <dt>{t('rendererNext.p3394.protocolTask', '协议任务')}</dt><dd>{delegation.value.protocolTaskId}</dd>
          <dt>{t('rendererNext.p3394.transport', '出站输送')}</dt>
          <dd data-run-center-transport-status={delegation.value.transportStatus ?? 'unavailable'}>
            {t(`rendererNext.p3394.transport.${delegation.value.transportStatus ?? 'unavailable'}`, delegation.value.transportStatus ?? 'Unavailable')}
          </dd>
          <dt>{t('rendererNext.p3394.peerOutcome', '对端业务状态')}</dt>
          <dd>{t(`personal_bot.delegation.${delegation.value.state}`, delegation.value.state)}</dd>
        </dl> : <p className="section-empty">{t('rendererNext.p3394.noDelegation', '此任务暂无委派记录')}</p>)}
      </div>
      <div data-run-center-protocol-events>
        <h4>{t('rendererNext.p3394.recentEvents', '本会话的近期协议事件')}</h4>
        {events.status === 'loading' && <p role="status">{t('common.loading', '正在加载…')}</p>}
        {events.status === 'error' && <p role="alert">{t('rendererNext.p3394.eventsFailed', '无法读取协议事件')}</p>}
        {events.status === 'ready' && (events.value.length ? <ul className="run-center-protocol-list">
          {[...events.value].reverse().map(event => <li key={JSON.stringify([event.agent_id, event.message_id, event.index, event.turn_id])}>
            <span>{event.data.phase === 'normalized' && event.data.ok !== undefined
              ? event.data.ok ? t('rendererNext.p3394.validationPassed', '协议校验通过')
                : t('rendererNext.p3394.validationRejected', '协议校验拒绝')
              : t('rendererNext.p3394.eventRecorded', '已记录协议事件')}</span>
            <code>{event.agent_id} · {event.message_id}</code>
            {event.data.error && <code>{event.data.error}</code>}
          </li>)}
        </ul> : <p className="section-empty">{t('conversation_info.protocol.empty', '暂无 P3394 协议事件')}</p>)}
      </div>
    </>}
  </details>;
}
