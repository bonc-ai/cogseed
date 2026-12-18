import { useEffect, useRef, useState } from 'react';
import { createRunCenterTask, readRunCenterAgents, type RunCenterAgentRegistry } from '../api/runCenter';
import type { useI18n } from '../i18n';
import { ContactsDialog } from './ContactsDialog';

type T = ReturnType<typeof useI18n>['t'];

export function RunCenterCreate({ t, accountGeneration, onClose, onCreated }: {
  t: T;
  accountGeneration: { current: number };
  onClose: () => void;
  onCreated: (taskId: string) => void;
}) {
  const [goal, setGoal] = useState('');
  const [agentId, setAgentId] = useState('');
  const [agents, setAgents] = useState<RunCenterAgentRegistry['agents']>([]);
  const [agentStatus, setAgentStatus] = useState<'loading' | 'ready' | 'error'>('loading');
  const [busy, setBusy] = useState<'save' | 'start' | null>(null);
  const [error, setError] = useState('');
  const active = useRef(false);
  const request = useRef<{ key: string; id: string } | null>(null);
  const inFlight = useRef(false);

  useEffect(() => {
    const account = accountGeneration.current;
    let current = true;
    active.current = true;
    void readRunCenterAgents().then(registry => {
      if (current && account === accountGeneration.current) {
        setAgents(registry.agents.filter(agent => agent.dispatchable && agent.definitionSource));
        setAgentStatus('ready');
      }
    }).catch(() => {
      if (current && account === accountGeneration.current) setAgentStatus('error');
    });
    return () => { current = false; active.current = false; };
  }, [accountGeneration]);

  async function submit(mode: 'start' | 'save') {
    if (inFlight.current || !goal.trim()) return;
    const account = accountGeneration.current;
    const task = goal.trim();
    const key = JSON.stringify([mode, task, agentId]);
    if (request.current?.key !== key) request.current = { key, id: `req-run-center-${crypto.randomUUID()}` };
    inFlight.current = true;
    setBusy(mode);
    setError('');
    try {
      const created = await createRunCenterTask(mode, request.current.id, task, agentId);
      if (active.current && account === accountGeneration.current) onCreated(created.taskId);
    } catch (cause) {
      if (active.current && account === accountGeneration.current) setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      inFlight.current = false;
      if (active.current && account === accountGeneration.current) setBusy(null);
    }
  }

  return <ContactsDialog title={t('run_center.create_title', '新建任务')} onClose={() => { if (!inFlight.current) onClose(); }}
    initialFocus="[data-run-center-create-goal]" footer={<>
      <button type="button" className="text-button" disabled={Boolean(busy)} onClick={onClose}>{t('common.cancel', '取消')}</button>
      <button type="button" className="text-button" disabled={Boolean(busy) || !goal.trim()} onClick={() => void submit('save')}>
        {busy === 'save' ? t('run_center.saving_planned', '正在保存…') : t('run_center.save_planned', '保存待办')}
      </button>
      <button type="button" className="primary-button" disabled={Boolean(busy) || !goal.trim()} onClick={() => void submit('start')}>
        {busy === 'start' ? t('run_center.creating', '正在启动…') : t('run_center.create_submit', '启动任务')}
      </button>
    </>}>
    <label htmlFor="run-center-goal">{t('run_center.create_task_label', '目标')}</label>
    <textarea id="run-center-goal" className="run-center-goal" data-run-center-create-goal value={goal} rows={5}
      disabled={Boolean(busy)} placeholder={t('run_center.create_task_placeholder', '描述你希望完成的结果')}
      onChange={event => setGoal(event.target.value)} />
    <label htmlFor="run-center-agent">{t('run_center.create_agent_label', '执行智能体')}</label>
    <select id="run-center-agent" className="run-center-goal" disabled={Boolean(busy) || agentStatus === 'loading'}
      value={agentId} onChange={event => setAgentId(event.target.value)}>
      <option value="">{t('run_center.default_agent', 'CogSeed（普通聊天兼容）')}</option>
      {agents.map(agent => <option key={agent.agentId} value={agent.agentId}>{agent.displayName}</option>)}
    </select>
    {agentStatus === 'loading' && <p role="status">{t('run_center.loading_agents', '正在加载智能体…')}</p>}
    {agentStatus === 'error' && <p role="status">{t('run_center.create_agent_unavailable', '暂时无法读取助手列表')}</p>}
    {error && <p className="plugin-install-error" role="alert">{error}</p>}
  </ContactsDialog>;
}
