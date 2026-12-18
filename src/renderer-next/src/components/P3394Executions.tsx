import { useCallback, useEffect, useRef, useState } from 'react';
import { listP3394Executions, readP3394Execution, type ExecutionRecord } from '../api/p3394';
import type { useI18n } from '../i18n';
import { Icon } from './Icon';

type T = ReturnType<typeof useI18n>['t'];
type LoadState = 'loading' | 'ready' | 'error';

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function timeLabel(value?: string): string {
  if (!value) return '';
  const at = Date.parse(value);
  return Number.isFinite(at) ? new Date(at).toLocaleString() : value;
}

export function P3394Executions({ t, accountGeneration }: {
  t: T;
  accountGeneration: { current: number };
}) {
  const [records, setRecords] = useState<ExecutionRecord[]>([]);
  const [state, setState] = useState<LoadState>('loading');
  const [error, setError] = useState('');
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [detail, setDetail] = useState<ExecutionRecord | null>(null);
  const [detailState, setDetailState] = useState<LoadState>('loading');
  const [detailError, setDetailError] = useState('');
  const listRequest = useRef(0);
  const detailRequest = useRef(0);
  const mounted = useRef(true);

  const loadList = useCallback(async () => {
    const request = ++listRequest.current;
    const account = accountGeneration.current;
    setState('loading');
    setError('');
    try {
      const result = await listP3394Executions();
      if (!mounted.current || request !== listRequest.current || account !== accountGeneration.current) return;
      setRecords(result.executions);
      setState('ready');
      setSelectedId((current) => current && result.executions.some((row) => row.executionId === current) ? current : null);
    } catch (cause) {
      if (!mounted.current || request !== listRequest.current || account !== accountGeneration.current) return;
      setRecords([]);
      setError(errorText(cause));
      setState('error');
    }
  }, [accountGeneration]);

  useEffect(() => {
    mounted.current = true;
    void loadList();
    return () => { mounted.current = false; listRequest.current += 1; detailRequest.current += 1; };
  }, [loadList]);

  const selectExecution = useCallback(async (executionId: string) => {
    const request = ++detailRequest.current;
    const account = accountGeneration.current;
    setSelectedId(executionId);
    setDetail(null);
    setDetailState('loading');
    setDetailError('');
    try {
      const result = await readP3394Execution(executionId);
      if (!mounted.current || request !== detailRequest.current || account !== accountGeneration.current) return;
      if (result.execution.executionId !== executionId) throw new Error('Local execution ID mismatch');
      setDetail(result.execution);
      setDetailState('ready');
    } catch (cause) {
      if (!mounted.current || request !== detailRequest.current || account !== accountGeneration.current) return;
      setDetail(null);
      setDetailError(errorText(cause));
      setDetailState('error');
    }
  }, [accountGeneration]);

  useEffect(() => {
    if (selectedId && state === 'ready' && !records.some((row) => row.executionId === selectedId)) {
      setSelectedId(null);
      setDetail(null);
    }
  }, [records, selectedId, state]);

  return (
    <section className="p3394-executions" data-p3394-executions aria-labelledby="p3394-executions-title">
      <header className="run-center-subhead">
        <div>
          <h3 id="p3394-executions-title">{t('rendererNext.p3394.title', '本机执行记录')}</h3>
        </div>
        <button type="button" className="text-button" data-p3394-refresh onClick={() => void loadList()} disabled={state === 'loading'}>
          <Icon name="refresh" />{t('common.refresh', '刷新')}
        </button>
      </header>

      {state === 'loading' && <div className="state-row" role="status" data-p3394-status="loading"><Icon name="loader" />{t('rendererNext.p3394.loading', '正在读取执行回执…')}</div>}
      {state === 'error' && (
        <div className="state-card plugin-error" role="alert" data-p3394-status="error">
          <Icon name="x-circle" />
          <div><strong>{t('rendererNext.p3394.failed', '读取执行回执失败')}</strong><p>{error}</p></div>
          <button type="button" className="text-button" data-p3394-retry onClick={() => void loadList()}>{t('rendererNext.retry', '重试')}</button>
        </div>
      )}
      {state === 'ready' && !records.length && (
        <div className="state-card" data-p3394-status="empty" role="status">
          <Icon name="activity" />
          <strong>{t('rendererNext.p3394.empty', '还没有本机执行记录')}</strong>
        </div>
      )}
      {state === 'ready' && records.length > 0 && (
        <div className="p3394-layout">
          <div className="p3394-list">
            {records.map((record) => (
              <button key={record.executionId} type="button" className={`p3394-row${selectedId === record.executionId ? ' is-selected' : ''}`}
                data-p3394-execution-id={record.executionId} aria-current={selectedId === record.executionId ? 'true' : undefined}
                onClick={() => void selectExecution(record.executionId)}>
                <span className="p3394-row-main"><strong>{record.kind}</strong><span>{record.status} · {record.boundary}</span></span>
                <span className="p3394-row-meta">{record.conversationId || record.sessionId} · {timeLabel(record.startedAt)}</span>
              </button>
            ))}
          </div>
          <aside className="plugin-detail p3394-detail" data-p3394-detail aria-label={t('rendererNext.p3394.detail', '执行详情')}>
            {!selectedId && <p className="section-empty">{t('rendererNext.p3394.select', '选择一条执行记录查看脱敏详情。')}</p>}
            {selectedId && detailState === 'loading' && <div className="state-row" role="status"><Icon name="loader" />{t('rendererNext.p3394.detailLoading', '正在读取执行详情…')}</div>}
            {selectedId && detailState === 'error' && (
              <div className="state-card plugin-error" role="alert">
                <Icon name="x-circle" />
                <div><strong>{t('rendererNext.p3394.detailFailed', '读取执行详情失败')}</strong><p>{detailError}</p></div>
                <button type="button" className="text-button" data-p3394-detail-retry onClick={() => void selectExecution(selectedId)}>{t('rendererNext.retry', '重试')}</button>
              </div>
            )}
            {selectedId && detailState === 'ready' && detail && (
              <>
                <div className="plugin-detail-head"><h3>{detail.executionId}</h3><span className="plugin-status">{detail.status}</span></div>
                <dl className="plugin-facts">
                  <dt>{t('rendererNext.p3394.id', '执行')}</dt><dd>{detail.executionId}</dd>
                  <dt>{t('rendererNext.p3394.kind', '类型')}</dt><dd>{detail.kind}</dd>
                  <dt>{t('rendererNext.p3394.boundary', '边界')}</dt><dd>{detail.boundary}</dd>
                  <dt>{t('rendererNext.p3394.session', '会话')}</dt><dd>{detail.sessionId}</dd>
                  {detail.conversationId && <><dt>{t('rendererNext.p3394.conversation', '会话定位')}</dt><dd>{detail.conversationId}</dd></>}
                  {detail.agentId && <><dt>{t('rendererNext.p3394.agent', '助手')}</dt><dd>{detail.agentId}</dd></>}
                  <dt>{t('rendererNext.p3394.started', '开始')}</dt><dd>{timeLabel(detail.startedAt)}</dd>
                  <dt>{t('rendererNext.p3394.updated', '更新')}</dt><dd>{timeLabel(detail.updatedAt)}</dd>
                  {detail.completedAt && <><dt>{t('rendererNext.p3394.completed', '结束')}</dt><dd>{timeLabel(detail.completedAt)}</dd></>}
                </dl>
              </>
            )}
          </aside>
        </div>
      )}
    </section>
  );
}
