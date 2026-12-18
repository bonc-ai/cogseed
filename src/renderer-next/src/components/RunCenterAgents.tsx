import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { buildDirectory, filters, type Filter } from './runDirectory';
import { readRunCenterAgents, type RunCenterAgentRegistry } from '../api/runCenter';
import type { useI18n } from '../i18n';
import { Icon } from './Icon';

type T = ReturnType<typeof useI18n>['t'];
type Agent = RunCenterAgentRegistry['agents'][number];
type Executor = Pick<Agent, 'displayName' | 'health' | 'stats' | 'currentTaskId'>;

export function RunCenterAgents({ t, accountGeneration, onTask }: {
  t: T;
  accountGeneration: { current: number };
  onTask: (taskId: string) => void;
}) {
  const [registry, setRegistry] = useState<RunCenterAgentRegistry | null>(null);
  const [refreshing, setRefreshing] = useState(true);
  const [error, setError] = useState('');
  const [search, setSearch] = useState('');
  const [filter, setFilter] = useState<Filter>('all');
  const request = useRef(0);

  const refresh = useCallback(async () => {
    const revision = ++request.current;
    const account = accountGeneration.current;
    setError('');
    setRefreshing(true);
    try {
      const next = await readRunCenterAgents();
      if (revision === request.current && account === accountGeneration.current) setRegistry(next);
    } catch (cause) {
      if (revision === request.current && account === accountGeneration.current) {
        setError(cause instanceof Error ? cause.message : String(cause));
      }
    } finally {
      if (revision === request.current && account === accountGeneration.current) setRefreshing(false);
    }
  }, [accountGeneration]);

  useEffect(() => {
    void refresh();
    return () => { request.current += 1; };
  }, [refresh]);

  const directory = useMemo(() => registry && buildDirectory(registry, search, filter), [registry, search, filter]);
  const query = search.trim().toLocaleLowerCase();
  const channels = filter === 'all' ? registry?.channels.filter(channel =>
    [channel.displayName, channel.platform].some(value => value.toLocaleLowerCase().includes(query))) ?? [] : [];
  const healthLabel = (health: string) => t(`run_center.agent_health_${health}`, t('run_center.agent_health_unknown', '状态未知'));

  function executorRow(item: Executor, id: string, subtitle?: string) {
    return (
      <li key={id} className="run-center-line">
        <div>
          <strong>{item.displayName}</strong>
          {subtitle && <span className="run-center-line-meta">{subtitle}</span>}
          <span className="run-center-line-meta">
            {t('run_center.agent_active_tasks', '{count} 个活跃任务', { count: item.stats.active })} ·{' '}
            {t('run_center.agent_completed_tasks', '{count} 个已完成', { count: item.stats.completed })} ·{' '}
            {t('run_center.agent_failed_tasks', '{count} 个需处理', { count: item.stats.failed })}
          </span>
        </div>
        <span className="plugin-status">{healthLabel(item.health)}</span>
        {item.currentTaskId && <button type="button" className="text-button" onClick={() => onTask(item.currentTaskId!)}>
          {t('run_center.agent_open_current_task', '当前运行')}
        </button>}
      </li>
    );
  }

  return (
    <>
      <header className="plugin-header">
        <h2>{t('run_center.view_agents', '智能体')}</h2>
        <button type="button" className="icon-button" data-run-center-agents-refresh disabled={refreshing}
          aria-label={t('common.refresh', '刷新')} title={t('common.refresh', '刷新')} onClick={() => void refresh()}>
          <Icon name="refresh" />
        </button>
      </header>
      {refreshing && !registry && <p className="state-row" role="status"><Icon name="loader" />{t('run_center.agents_loading', '正在加载智能体注册表…')}</p>}
      {error && <div className="state-card plugin-error" role="alert">
        <div><strong>{t('run_center.agents_failed', '无法加载智能体注册表')}</strong><p>{error}</p></div>
        <button type="button" className="text-button" onClick={() => void refresh()}>{t('rendererNext.retry', '重试')}</button>
      </div>}
      {directory && <>
        <dl className="run-center-metrics" aria-label={t('run_center.agents_summary', '智能体注册表摘要')}>
          <div><dt>{t('run_center.agent_native_count', '内置角色')}</dt><dd>{directory.counts.native}</dd></div>
          <div><dt>{t('run_center.agent_external_count', '外接执行器')}</dt><dd>{directory.counts.external}</dd></div>
          <div><dt>{t('run_center.agent_busy_task_count', '执行中任务')}</dt><dd>{directory.counts.busy}</dd></div>
          <div><dt>{t('run_center.agent_attention_task_count', '需处理任务')}</dt><dd>{directory.counts.attention}</dd></div>
        </dl>
        <div className="run-center-toolbar">
          <input type="search" value={search} placeholder={t('run_center.agent_search_placeholder', '搜索智能体、来源或运行时')}
            aria-label={t('run_center.agent_search_placeholder', '搜索智能体、来源或运行时')} onChange={event => setSearch(event.target.value)} />
          <select value={filter} onChange={event => setFilter(event.target.value as Filter)} aria-label={t('run_center.display_mode', '筛选')}>
            {filters.map(value => <option key={value} value={value}>{t(`run_center.agent_filter_${value}`, value)}</option>)}
          </select>
        </div>
        {!directory.nativeAgents.length && !directory.externalExecutors.length && !channels.length &&
          <p className="section-empty">{t(query || filter !== 'all' ? 'run_center.agents_no_matches' : 'run_center.agents_empty', '暂无智能体成员信息')}</p>}
        {directory.nativeAgents.length > 0 && <section className="run-center-section">
          <details>
            <summary>{t('run_center.native_agents_section', '内置智能体')} <span className="count">{directory.nativeAgents.length}</span></summary>
            <ul>{directory.nativeAgents.map(agent => executorRow(agent, agent.agentId, agent.runtimeKind))}</ul>
          </details>
        </section>}
        {directory.externalExecutors.length > 0 && <section className="run-center-section">
          <h3>{t('run_center.external_agents_section', '外接执行器')}</h3>
          <ul>{directory.externalExecutors.map(item => executorRow(item, item.key,
            item.installed ? undefined : t('run_center.agent_executor_not_installed_detail', '本机未安装')))}</ul>
        </section>}
        {channels.length > 0 && <section className="run-center-section">
          <h3>{t('run_center.channels_section', '消息渠道')}</h3>
          <ul>{channels.map(channel => <li key={channel.channelId} className="run-center-line">
            <div><strong>{channel.displayName}</strong><span className="run-center-line-meta">{channel.platform}</span></div>
            <span className="plugin-status">{healthLabel(channel.health)}</span>
          </li>)}</ul>
        </section>}
      </>}
    </>
  );
}
