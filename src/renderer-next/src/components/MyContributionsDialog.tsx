import { useEffect, useRef, useState } from 'react';
import { Button, Field } from './SharedFormControls';
import { ContactsDialog } from './ContactsDialog';
import { SharedSegments } from './SharedPageParts';
import type { useI18n } from '../i18n';
import {
  readContributionWithdrawalHistory, readMyContributions, requestContributionWithdrawal, withdrawPendingContribution,
} from '../api/contribution';
import { listSkills, type Skill as LocalSkill } from '../api/connections';
import { listAgents, type AgentSummary } from '../api/agents';
import { SkillContributionDialog } from './SkillContributionDialog';
import { AgentContributionDialog } from './AgentContributionDialog';
import './skill-contribution.css';

type T = ReturnType<typeof useI18n>['t'];
type MineFilter = 'all' | 'pending' | 'rejected' | 'published' | 'withdrawal';
type MineType = 'all' | 'skill' | 'agent';

type MineSubmission = {
  submission_id?: string;
  status?: string;
  version?: string;
  submitted_at?: string;
  updated_at?: string;
  returned_reason?: string;
};

type MineItem = {
  entry_id?: string;
  content_id?: string;
  content_type?: string;
  name?: string;
  title?: string;
  current_published_version?: string;
  content_status?: string;
  updated_at?: string;
  latest_submission?: MineSubmission;
  withdrawal_request?: { status?: string; reason?: string; rejected_reason?: string } | null;
};

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function reasonText(reason: string | undefined, t: T): string {
  if (!reason) return t('skills.contribute_unavailable', '当前无法使用贡献功能。');
  return t(`skills.contribute_reason.${reason}`, t('skills.contribute_unavailable', '当前无法使用贡献功能。'));
}

function itemsOf(cache: unknown): MineItem[] {
  if (!cache || typeof cache !== 'object') return [];
  const record = cache as { items?: unknown };
  const raw = record.items;
  const list = Array.isArray(raw) ? raw : raw && typeof raw === 'object' ? Object.values(raw) : [];
  return list.filter((item): item is MineItem => Boolean(item) && typeof item === 'object') as MineItem[];
}

function itemKey(item: MineItem, index: number): string {
  return item.entry_id || item.content_id || item.latest_submission?.submission_id || `mine-${index}`;
}

function itemStatus(item: MineItem): string {
  return String(item.latest_submission?.status || item.content_status || '').toUpperCase();
}

function itemTitle(item: MineItem): string {
  return item.name || item.title || item.content_id || item.entry_id || '';
}

function itemTime(item: MineItem): string {
  return item.latest_submission?.submitted_at || item.latest_submission?.updated_at || item.updated_at || '';
}

function itemType(item: MineItem): 'skill' | 'agent' {
  return item.content_type === 'agent' ? 'agent' : 'skill';
}

function matchesFilter(item: MineItem, filter: MineFilter): boolean {
  const status = itemStatus(item);
  if (filter === 'pending') return status === 'PENDING_REVIEW' || status === 'PENDING';
  if (filter === 'rejected') return status === 'RETURNED' || status === 'REJECTED';
  if (filter === 'published') return Boolean(item.current_published_version) || item.content_status === 'published';
  if (filter === 'withdrawal') return Boolean(item.withdrawal_request);
  return true;
}

function statusMessage(item: MineItem, t: T): string {
  const status = itemStatus(item);
  if (status === 'PENDING_REVIEW') return t('skills.contribute_mine_msg.pending', '运营正在审核此提交。审核前你可以撤回提交。');
  if (status === 'RETURNED' || status === 'REJECTED') return t('skills.contribute_mine_msg.returned', '提交被退回，请修改后重新提交。');
  if (status === 'WITHDRAWN') return t('skills.contribute_mine_msg.withdrawn', '这条待审核提交已由你撤回。');
  if (status === 'ACCEPTED') return t('skills.contribute_mine_msg.accepted', '审核已接受，发布角色尚未发布。');
  if (item.current_published_version) {
    return t('skills.contribute_mine_msg.published', '当前发布版本 v{version}。新版本需重新审核和发布。', {
      version: item.current_published_version,
    });
  }
  return '';
}

export function MyContributionsDialog({ t, onClose }: { t: T; onClose: () => void }) {
  const [state, setState] = useState<'loading' | 'ready' | 'error'>('loading');
  const [items, setItems] = useState<MineItem[]>([]);
  const [stale, setStale] = useState(false);
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [busyId, setBusyId] = useState('');
  const [confirm, setConfirm] = useState<MineItem | null>(null);
  const [filter, setFilter] = useState<MineFilter>('all');
  const [type, setType] = useState<MineType>('all');
  const [query, setQuery] = useState('');
  const [selectedKey, setSelectedKey] = useState('');
  const [withdrawFor, setWithdrawFor] = useState<MineItem | null>(null);
  const [withdrawReason, setWithdrawReason] = useState('');
  const [withdrawBusy, setWithdrawBusy] = useState(false);
  const [withdrawError, setWithdrawError] = useState('');
  const [newVersionFor, setNewVersionFor] = useState<MineItem | null>(null);
  const [localSkills, setLocalSkills] = useState<LocalSkill[]>([]);
  const [newVersionSkill, setNewVersionSkill] = useState<LocalSkill | null>(null);
  const [localAgents, setLocalAgents] = useState<AgentSummary[]>([]);
  const [newVersionAgent, setNewVersionAgent] = useState<AgentSummary | null>(null);
  const [newVersionError, setNewVersionError] = useState('');
  const [newVersionBusy, setNewVersionBusy] = useState(false);
  const [historyFor, setHistoryFor] = useState<MineItem | null>(null);
  const [historyItems, setHistoryItems] = useState<Array<Record<string, unknown>>>([]);
  const [historyBusy, setHistoryBusy] = useState(false);
  const [historyError, setHistoryError] = useState('');
  const alive = useRef(true);

  async function load(refresh = false) {
    setState('loading');
    setError('');
    try {
      const result = await readMyContributions(refresh);
      if (!alive.current) return;
      if (result.ok === false) {
        setMessage(reasonText(typeof result.reason === 'string' ? result.reason : undefined, t));
        setState('error');
        return;
      }
      setItems(itemsOf(result.cache));
      setStale(Boolean(result.stale));
      setState('ready');
    } catch (cause) {
      if (!alive.current) return;
      setMessage(errorText(cause));
      setState('error');
    }
  }

  useEffect(() => {
    alive.current = true;
    void load(false);
    return () => { alive.current = false; };
  }, []);

  async function withdraw(item: MineItem) {
    const submissionId = item.latest_submission?.submission_id;
    if (!submissionId || busyId) return;
    setBusyId(submissionId);
    setError('');
    setNotice('');
    try {
      const result = await withdrawPendingContribution(submissionId);
      if (!alive.current) return;
      if (result.ok === false) {
        setError(reasonText(typeof result.reason === 'string' ? result.reason : undefined, t));
        return;
      }
      setConfirm(null);
      setNotice(t('skills.contribute_withdrawn_toast', '待审核提交已撤回。'));
      await load(true);
    } catch (cause) {
      if (alive.current) setError(errorText(cause));
    } finally {
      if (alive.current) setBusyId('');
    }
  }

  async function submitWithdrawal() {
    const item = withdrawFor;
    if (!item?.content_id || withdrawBusy) return;
    const reason = withdrawReason.trim();
    if (!reason) {
      setWithdrawError(t('skills.contribute_withdrawal_reason', '请说明申请撤回已发布内容的原因。'));
      return;
    }
    setWithdrawBusy(true);
    setWithdrawError('');
    try {
      const result = await requestContributionWithdrawal(item.content_id, reason);
      if (!alive.current) return;
      if (result.ok === false) {
        setWithdrawError(reasonText(typeof result.reason === 'string' ? result.reason : undefined, t));
        return;
      }
      setWithdrawFor(null);
      setWithdrawReason('');
      setNotice(t('skills.contribute_withdrawal_requested_toast', '撤回申请已提交，等待治理角色处置。'));
      await load(true);
    } catch (cause) {
      if (alive.current) setWithdrawError(errorText(cause));
    } finally {
      if (alive.current) setWithdrawBusy(false);
    }
  }

  async function beginNewVersion(item: MineItem) {
    if (!item.content_id || newVersionBusy) return;
    setNewVersionFor(item);
    setNewVersionSkill(null);
    setNewVersionAgent(null);
    setNewVersionError('');
    setNewVersionBusy(true);
    try {
      if (item.content_type === 'agent') {
        const all = await listAgents();
        if (!alive.current) return;
        setLocalAgents(all.filter(agent => agent.source === 'custom'));
      } else {
        const all = await listSkills();
        if (!alive.current) return;
        setLocalSkills(all.filter(skill => skill.source === 'custom'
          && skill.category !== 'external' && skill.category !== 'workspace'));
      }
    } catch (cause) {
      if (alive.current) setNewVersionError(errorText(cause));
    } finally {
      if (alive.current) setNewVersionBusy(false);
    }
  }

  async function openWithdrawalHistory(item: MineItem) {
    if (!item.content_id) return;
    setHistoryFor(item);
    setHistoryItems([]);
    setHistoryError('');
    setHistoryBusy(true);
    try {
      const result = await readContributionWithdrawalHistory(item.content_id);
      if (!alive.current) return;
      if (result.ok === false) {
        setHistoryError(reasonText(typeof result.reason === 'string' ? result.reason : undefined, t));
        return;
      }
      const resultRecord = result.result as { items?: unknown } | undefined;
      setHistoryItems(Array.isArray(resultRecord?.items)
        ? resultRecord.items.filter((entry): entry is Record<string, unknown> =>
          Boolean(entry) && typeof entry === 'object') : []);
    } catch (cause) {
      if (alive.current) setHistoryError(errorText(cause));
    } finally {
      if (alive.current) setHistoryBusy(false);
    }
  }

  const rows = items.map((item, index) => ({ item, index, key: itemKey(item, index) }));
  const needle = query.trim().toLocaleLowerCase();
  const visibleRows = rows.filter(({ item, key }) => {
    if (type !== 'all' && itemType(item) !== type) return false;
    if (!matchesFilter(item, filter)) return false;
    if (needle && !`${itemTitle(item)} ${item.content_id || ''} ${key}`.toLocaleLowerCase().includes(needle)) return false;
    return true;
  });
  const selected = rows.find(row => row.key === selectedKey)?.item ?? null;
  const busy = Boolean(busyId) || withdrawBusy;

  const filterItems = (['all', 'pending', 'rejected', 'published', 'withdrawal'] as const).map(value => ({
    value, label: t(`skills.contribute_mine_filter.${value}`, value),
    attrs: { 'data-my-contributions-filter': value },
  }));
  const typeItems = (['all', 'skill', 'agent'] as const).map(value => ({
    value, label: t(`skills.contribute_mine_type.${value}`, value),
    attrs: { 'data-my-contributions-type': value },
  }));
  const pendingCount = items.filter(item => matchesFilter(item, 'pending')).length;
  const publishedCount = items.filter(item => matchesFilter(item, 'published')).length;

  return (
    <ContactsDialog title={t('skills.contribute_mine', '我的贡献')}
      description={t('skills.contribute_mine_desc', '查看提交与审核状态，维护已发布的技能。')}
      onClose={() => { if (!busy) onClose(); }}
      initialFocus="[data-my-contributions-close]"
      footer={<>
        <Button label={t('rendererNext.retry', '重试')} size="sm" disabled={state === 'loading' || busy}
          attrs={{ 'data-my-contributions-refresh': '' }} onClick={() => { void load(true); }} />
        <Button label={t('common.cancel', '取消')} role="secondary" disabled={busy}
          attrs={{ 'data-my-contributions-close': '' }} onClick={onClose} />
      </>}>
      <div data-my-contributions>
        {stale && <p className="hub-task-template-note">{t('skills.contribute_mine_stale', 'Hub 暂时无法刷新，当前显示上次保存的结果。')}</p>}
        {notice && <p role="status" data-my-contributions-notice>{notice}</p>}
        {error && <p className="plugin-install-error" role="alert" data-my-contributions-error>{error}</p>}
        {state === 'loading' && <p role="status">{t('common.loading', '加载中…')}</p>}
        {state === 'error' && <p className="plugin-install-error" role="alert">{message}</p>}
        {state === 'ready' && !items.length && <p className="hub-task-template-note" data-my-contributions-empty>
          {t('skills.contribute_mine_empty', '暂无贡献记录')}
        </p>}
        {state === 'ready' && items.length > 0 && (
          <>
            <p className="hub-task-template-note" data-my-contributions-summary>
              {`${items.length} ${t('skills.contribute_mine_total', '项贡献')} · ${pendingCount} ${t('skills.contribute_mine_pending', '项待审核')} · ${publishedCount} ${t('skills.contribute_mine_published', '项已发布')}`}
            </p>
            <div className="my-contributions-tools">
              <Field id="my-contributions-search" type="search" value={query} onChange={setQuery}
                ariaLabel={t('skills.contribute_mine_search', '搜索我的贡献')}
                placeholder={t('skills.contribute_mine_search', '搜索我的贡献')}
                attrs={{ 'data-my-contributions-search': '' }} />
              <SharedSegments label={t('skills.contribute_mine_filters', '筛选贡献状态')}
                value={filter} items={filterItems} onChange={setFilter} />
              <SharedSegments label={t('skills.contribute_mine_types', '按类型筛选')}
                value={type} items={typeItems} onChange={setType} />
            </div>
            {!visibleRows.length && <p className="hub-task-template-note" data-my-contributions-no-match>
              {t('skills.contribute_mine_no_match', '没有匹配的贡献')}
            </p>}
            {visibleRows.length > 0 && (
              <ul className="my-contributions-list" aria-label={t('skills.contribute_mine_list', '贡献列表')}>
                {visibleRows.map(({ item, index, key }) => {
                  const status = itemStatus(item);
                  const pending = status === 'PENDING_REVIEW' && item.latest_submission?.submission_id;
                  return (
                    <li key={key} data-my-contribution-id={key}>
                      <div className="my-contribution-main">
                        <strong>{itemTitle(item)}</strong>
                        <span data-my-contribution-status={status}>
                          {t(`skills.contribute_status.${status}`, status || t('skills.contribute_status_unknown', '未知状态'))}
                        </span>
                        {item.latest_submission?.version && <small>v{item.latest_submission.version}</small>}
                        {itemTime(item) && <small>{itemTime(item)}</small>}
                      </div>
                      <div className="skill-version-actions">
                        <Button size="sm" label={t('skills.contribute_mine_detail', '贡献详情')}
                          attrs={{ 'data-my-contribution-detail': key }}
                          onClick={() => setSelectedKey(selectedKey === key ? '' : key)} />
                        {pending && (
                          <Button size="sm" label={t('skills.contribute_withdraw_pending', '撤回投稿')}
                            disabled={busy} attrs={{ 'data-contribution-withdraw-pending': pending }}
                            onClick={() => setConfirm(item)} />
                        )}
                      </div>
                    </li>
                  );
                })}
              </ul>
            )}
            {selected && (
              <section className="my-contribution-detail" data-my-contribution-detail-panel={selectedKey}>
                <h4>{t('skills.contribute_mine_detail', '贡献详情')} · {itemTitle(selected)}</h4>
                <p>{statusMessage(selected, t)}</p>
                {selected.latest_submission?.returned_reason && <p>{selected.latest_submission.returned_reason}</p>}
                {selected.withdrawal_request && (
                  <p data-my-contribution-withdrawal-status>
                    {t(`skills.contribute_withdrawal_state.${String(selected.withdrawal_request.status || '').toUpperCase()}`,
                      String(selected.withdrawal_request.status || ''))}
                    {selected.withdrawal_request.reason ? ` · ${selected.withdrawal_request.reason}` : ''}
                  </p>
                )}
                {selected.content_id && selected.content_status === 'published'
                  && String(selected.withdrawal_request?.status || '').toUpperCase() !== 'PENDING' && (
                  <Button size="sm" role="danger" label={t('skills.contribute_withdrawal_record', '撤回申请')}
                    attrs={{ 'data-my-contribution-withdraw-request': selected.content_id }}
                    onClick={() => {
                      setWithdrawFor(selected);
                      setWithdrawReason('');
                      setWithdrawError('');
                    }} />
                )}
                {selected.content_id && (
                  <Button size="sm" label={t('skills.contribute_new_version', '提交新版本')}
                    attrs={{ 'data-my-contribution-new-version': selected.content_id }}
                    onClick={() => { void beginNewVersion(selected); }} />
                )}
                {selected.content_id && (
                  <Button size="sm" label={t('skills.contribute_withdrawal_history', '撤回申请历史')}
                    attrs={{ 'data-my-contribution-withdrawal-history': selected.content_id }}
                    onClick={() => { void openWithdrawalHistory(selected); }} />
                )}
              </section>
            )}
          </>
        )}
        {confirm && (
          <ContactsDialog title={t('skills.contribute_withdraw_pending_confirm', '确定撤回这条待处理投稿吗？')}
            onClose={() => { if (!busy) setConfirm(null); }}
            initialFocus="[data-contribution-withdraw-cancel]"
            footer={<>
              <Button label={t('common.cancel', '取消')} role="secondary" disabled={busy}
                attrs={{ 'data-contribution-withdraw-cancel': '' }} onClick={() => setConfirm(null)} />
              <Button label={t('skills.contribute_withdraw_pending', '撤回投稿')} role="danger" loading={Boolean(busyId)}
                disabled={busy} attrs={{ 'data-contribution-withdraw-confirm': '' }}
                onClick={() => { void withdraw(confirm); }} />
            </>}>
            <p>{itemTitle(confirm)}</p>
          </ContactsDialog>
        )}
        {withdrawFor && (
          <ContactsDialog title={t('skills.contribute_withdrawal_record', '撤回申请')}
            description={t('skills.contribute_withdrawal_notice', '撤回申请需经内容治理审核后才生效；待处理期间内容保持发布。')}
            onClose={() => { if (!withdrawBusy) setWithdrawFor(null); }}
            initialFocus="[data-my-contribution-withdrawal-cancel]"
            footer={<>
              <Button label={t('common.cancel', '取消')} role="secondary" disabled={withdrawBusy}
                attrs={{ 'data-my-contribution-withdrawal-cancel': '' }} onClick={() => setWithdrawFor(null)} />
              <Button label={t('skills.contribute_withdrawal_record', '撤回申请')} role="danger"
                loading={withdrawBusy} disabled={withdrawBusy}
                attrs={{ 'data-my-contribution-withdrawal-confirm': '' }}
                onClick={() => { void submitWithdrawal(); }} />
            </>}>
            <label htmlFor="my-contribution-withdrawal-reason">
              {t('skills.contribute_withdrawal_reason', '请说明申请撤回已发布内容的原因。')}
            </label>
            <Field id="my-contribution-withdrawal-reason" kind="textarea" value={withdrawReason}
              disabled={withdrawBusy} onChange={setWithdrawReason}
              attrs={{ rows: 3, 'data-my-contribution-withdrawal-reason': '' }} />
            {withdrawError && <p className="plugin-install-error" role="alert"
              data-my-contribution-withdrawal-error>{withdrawError}</p>}
          </ContactsDialog>
        )}
        {historyFor && (
          <ContactsDialog title={t('skills.contribute_withdrawal_history', '撤回申请历史')}
            onClose={() => { if (!historyBusy) setHistoryFor(null); }}
            initialFocus="[data-my-contribution-withdrawal-history-close]"
            footer={
              <Button label={t('common.cancel', '取消')} role="secondary" disabled={historyBusy}
                attrs={{ 'data-my-contribution-withdrawal-history-close': '' }}
                onClick={() => setHistoryFor(null)} />
            }>
            <div data-my-contribution-withdrawal-history-dialog={historyFor.content_id}>
              {historyBusy && <p role="status">{t('common.loading', '加载中…')}</p>}
              {historyError && <p className="plugin-install-error" role="alert">{historyError}</p>}
              {!historyBusy && !historyError && !historyItems.length && (
                <p className="hub-task-template-note" data-my-contribution-withdrawal-history-empty>
                  {t('skills.contribute_withdrawal_history_empty', '暂无撤回申请')}
                </p>
              )}
              {historyItems.length > 0 && (
                <ul className="my-contributions-list">
                  {historyItems.map((entry, index) => {
                    const status = String(entry.status || '').toUpperCase();
                    return (
                      <li key={String(entry.request_id || entry.id || index)} data-my-contribution-withdrawal-history-item>
                        <div className="my-contribution-main">
                          <span>{t(`skills.contribute_withdrawal_state.${status}`, status)}</span>
                          {entry.reason ? <small>{String(entry.reason)}</small> : null}
                          {entry.rejected_reason ? <small>{String(entry.rejected_reason)}</small> : null}
                          <small>{String(entry.requested_at || entry.created_at || '')}</small>
                        </div>
                      </li>
                    );
                  })}
                </ul>
              )}
            </div>
          </ContactsDialog>
        )}
        {newVersionFor && !newVersionSkill && !newVersionAgent && (
          <ContactsDialog title={t('skills.contribute_new_version', '提交新版本')}
            description={newVersionFor.content_type === 'agent'
              ? t('skills.contribute_new_version_pick_agent_desc', '选择一个本机自建智能体作为新版本的来源。')
              : t('skills.contribute_new_version_pick_desc', '选择一个本机自建技能作为新版本的来源。')}
            onClose={() => { if (!newVersionBusy) setNewVersionFor(null); }}
            initialFocus="[data-my-contribution-new-version-cancel]"
            footer={
              <Button label={t('common.cancel', '取消')} role="secondary" disabled={newVersionBusy}
                attrs={{ 'data-my-contribution-new-version-cancel': '' }}
                onClick={() => setNewVersionFor(null)} />
            }>
            <div data-my-contribution-new-version-picker={newVersionFor.content_id}>
              {newVersionBusy && <p role="status">{t('common.loading', '加载中…')}</p>}
              {newVersionError && <p className="plugin-install-error" role="alert">{newVersionError}</p>}
              {!newVersionBusy && !newVersionError && !(newVersionFor.content_type === 'agent'
                ? localAgents.length : localSkills.length) && (
                <p className="hub-task-template-note" data-my-contribution-new-version-empty>
                  {newVersionFor.content_type === 'agent'
                    ? t('skills.contribute_new_version_no_local_agent', '没有可提交的自建智能体')
                    : t('skills.contribute_new_version_no_local', '没有可提交的自建技能')}
                </p>
              )}
              {newVersionFor.content_type === 'agent' && localAgents.length > 0 && (
                <ul className="my-contributions-list">
                  {localAgents.map(agent => (
                    <li key={agent.agent_id}>
                      <span>{agent.name}</span>
                      <Button size="sm" label={t('skills.contribute_new_version', '提交新版本')}
                        attrs={{ 'data-my-contribution-new-version-agent': agent.agent_id }}
                        onClick={() => setNewVersionAgent(agent)} />
                    </li>
                  ))}
                </ul>
              )}
              {newVersionFor.content_type !== 'agent' && localSkills.length > 0 && (
                <ul className="my-contributions-list">
                  {localSkills.map(skill => (
                    <li key={skill.id}>
                      <span>{skill.name}</span>
                      <Button size="sm" label={t('skills.contribute_new_version', '提交新版本')}
                        attrs={{ 'data-my-contribution-new-version-skill': skill.id }}
                        onClick={() => setNewVersionSkill(skill)} />
                    </li>
                  ))}
                </ul>
              )}
            </div>
          </ContactsDialog>
        )}
        {newVersionSkill && newVersionFor?.content_id && (
          <SkillContributionDialog t={t} skill={newVersionSkill} targetContentId={newVersionFor.content_id}
            onClose={() => { setNewVersionSkill(null); setNewVersionFor(null); }}
            onSubmit={() => { void load(true); }} />
        )}
        {newVersionAgent && newVersionFor?.content_id && (
          <AgentContributionDialog t={t} agent={newVersionAgent} targetContentId={newVersionFor.content_id}
            onClose={() => { setNewVersionAgent(null); setNewVersionFor(null); }}
            onSubmit={() => { void load(true); }} />
        )}
      </div>
    </ContactsDialog>
  );
}
