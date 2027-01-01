import { useCallback, useEffect, useId, useRef, useState } from 'react';
import {
  getSpace, listSpaceConversations, listSpaces, listWorkspaceArtifacts, listWorkspaceAssets, openWorkspaceArtifact,
  openWorkspaceDirectory, updateWorkspace, type SpaceConversation, type SpaceItem, type SpaceOrigin, type WorkspaceArtifact, type WorkspaceAsset,
} from '../api/spaces';
import { listAgents } from '../api/agents';
import { readRunCenterBoard, runCenterTaskTitle, type BoardTask } from '../api/runCenter';
import type { WorkspaceTemplateSelection } from '../api/workspaceTemplates';
import type { useI18n } from '../i18n';
import { Icon } from './Icon';
import { WorkspaceAction } from './WorkspaceConfiguration';
import { WorkspaceSetupDialog } from './WorkspaceSetupDialog';
import { WorkspaceTemplatePicker } from './WorkspaceTemplatePicker';
import { WorkspaceAssetDetails, WorkspaceStartTask } from './WorkspaceDetailDialogs';
import { taskStatusLabel, taskTone } from './RunCenterDetail';
import { Button } from './SharedFormControls';
import { Badge, SharedEmptyState, SharedModuleHeader, SharedTabs } from './SharedPageParts';

type T = ReturnType<typeof useI18n>['t'];
type LoadState = 'loading' | 'ready' | 'error';
type WorkspaceTab = 'tasks' | 'artifacts' | 'assets';
type DetailAction = { kind: 'asset'; asset: WorkspaceAsset } | { kind: 'start' };

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function spaceName(space: SpaceItem, t: T): string {
  return space.name || t('rendererNext.spaces.unnamed', '未命名空间');
}

function displayDate(value: string | undefined, lang: string, dateOnly = false): string {
  if (!value) return '';
  const at = Date.parse(value);
  if (!Number.isFinite(at)) return value;
  return dateOnly ? new Date(at).toLocaleDateString(lang) : new Date(at).toLocaleString(lang);
}

export function WorkspaceSpaces({ t, lang, accountGeneration, onChanged, onStartTask, onOpenTask }: {
  t: T;
  lang: string;
  accountGeneration: { current: number };
  onChanged: () => void;
  onStartTask?: (assistantId: string, spaceId: string) => Promise<void>;
  onOpenTask?: (taskId: string) => void;
}) {
  const [spaces, setSpaces] = useState<SpaceItem[]>([]);
  const [state, setState] = useState<LoadState>('loading');
  const [error, setError] = useState('');
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [detail, setDetail] = useState<{ space: SpaceItem; origin?: SpaceOrigin } | null>(null);
  const [spaceTasks, setSpaceTasks] = useState<BoardTask[]>([]);
  const [taskAgents, setTaskAgents] = useState<ReadonlyMap<string, string>>(() => new Map());
  const [conversationAgents, setConversationAgents] = useState<ReadonlyMap<string, string>>(() => new Map());
  const [detailState, setDetailState] = useState<LoadState>('loading');
  const [detailError, setDetailError] = useState('');
  const [tasksState, setTasksState] = useState<LoadState>('loading');
  const [setup, setSetup] = useState<{ selection?: WorkspaceTemplateSelection; initial?: SpaceItem }>();
  const [templatePicker, setTemplatePicker] = useState(false);
  const [tab, setTab] = useState<WorkspaceTab>('tasks');
  const [artifacts, setArtifacts] = useState<WorkspaceArtifact[]>([]);
  const [assets, setAssets] = useState<WorkspaceAsset[]>([]);
  const [collectionState, setCollectionState] = useState<LoadState>('loading');
  const [collectionRevision, setCollectionRevision] = useState(0);
  const [detailAction, setDetailAction] = useState<DetailAction>();
  const [actionError, setActionError] = useState('');
  const tabPanelId = useId();
  const listRequest = useRef(0);
  const detailRequest = useRef(0);
  const mounted = useRef(true);
  const list = useRef<HTMLElement>(null);
  const detailPanel = useRef<HTMLElement>(null);

  const loadList = useCallback(async (background = false) => {
    const request = ++listRequest.current;
    const account = accountGeneration.current;
    if (!background) {
      setState('loading');
      setError('');
    }
    try {
      const next = await listSpaces();
      if (request !== listRequest.current || !mounted.current || account !== accountGeneration.current) return;
      setSpaces(next);
      setState('ready');
      setSelectedId((current) => current && next.some((space) => space.space_id === current) ? current : null);
    } catch (cause) {
      if (request !== listRequest.current || !mounted.current || account !== accountGeneration.current || background) return;
      setSpaces([]);
      setError(errorText(cause));
      setState('error');
    }
  }, [accountGeneration]);

  useEffect(() => {
    mounted.current = true;
    void loadList();
    return () => { mounted.current = false; listRequest.current += 1; detailRequest.current += 1; };
  }, [loadList]);

  const selectSpace = useCallback(async (spaceId: string) => {
    const request = ++detailRequest.current;
    const account = accountGeneration.current;
    setSelectedId(spaceId);
    setTab('tasks');
    setDetailAction(undefined);
    setActionError('');
    setDetail(null);
    setSpaceTasks([]);
    setTaskAgents(new Map());
    setConversationAgents(new Map());
    setDetailState('loading');
    setTasksState('loading');
    setDetailError('');
    if (matchMedia('(max-width: 800px)').matches) requestAnimationFrame(() => detailPanel.current?.focus());
    const current = () => request === detailRequest.current && mounted.current && account === accountGeneration.current;
    void Promise.all([
      listSpaceConversations(spaceId),
      readRunCenterBoard(),
      listAgents().catch(() => []),
    ]).then(([conversations, board, agents]) => {
      if (!current()) return;
      const conversationIds = new Set(conversations.conversations.map(conversation => conversation.conversation_id));
      setConversationAgents(new Map(conversations.conversations.map(conversation => [conversation.conversation_id,
        conversation.personal_bot_agent_id || conversation.agent_id || conversation.agent_ids?.[0] || ''])));
      setSpaceTasks(board.tasks
        .filter(task => Boolean(task.conversationId) && conversationIds.has(task.conversationId!)
          && !task.parentTaskId && !task.isSubTurn)
        .sort((left, right) => Date.parse(right.updatedAt) - Date.parse(left.updatedAt)));
      setTaskAgents(new Map(agents.map(agent => [agent.agent_id, agent.name])));
      setTasksState('ready');
    }, () => { if (current()) setTasksState('error'); });
    try {
      const resource = await getSpace(spaceId);
      if (!current()) return;
      if (resource.space.space_id !== spaceId) throw new Error(t('rendererNext.spaces.detailFailed', '读取空间详情失败'));
      setDetail(resource);
      setDetailState('ready');
    } catch (cause) {
      if (!current()) return;
      setDetail(null);
      setSpaceTasks([]);
      setDetailError(errorText(cause));
      setDetailState('error');
      setTasksState('error');
    }
  }, [accountGeneration, t]);

  useEffect(() => {
    if (!selectedId || tab === 'tasks') return;
    let active = true;
    const account = accountGeneration.current;
    const current = () => active && account === accountGeneration.current;
    setCollectionState('loading');
    const operation = tab === 'artifacts'
      ? listWorkspaceArtifacts(selectedId).then(rows => { if (current()) setArtifacts(rows); })
      : listWorkspaceAssets(selectedId).then(rows => { if (current()) setAssets(rows); });
    void operation.then(() => { if (current()) setCollectionState('ready'); }, () => {
      if (current()) setCollectionState('error');
    });
    return () => { active = false; };
  }, [accountGeneration, collectionRevision, selectedId, tab]);

  function returnToList() {
    const id = selectedId;
    detailRequest.current += 1;
    setSelectedId(null);
    setDetailAction(undefined);
    if (id) requestAnimationFrame(() => list.current?.querySelector<HTMLElement>(`[data-space-id="${CSS.escape(id)}"]`)?.focus());
  }

  const selected = selectedId ? spaces.find((space) => space.space_id === selectedId) : null;
  const primaryRole = detail?.space.primary_template_id || detail?.space.template_id;
  const summary = detail?.space.description || detail?.space.sustained_outcome;
  const skillCount = selected?.skill_count ?? selected?.extra_skills?.length;
  const projectLinked = Boolean(detail?.space.project_dir);
  const sourceLabel = detail?.origin?.template_name
    ? `${detail.origin.template_name}${detail.origin.version ? ` · ${detail.origin.version}` : ''}`
    : t('rendererNext.spaces.noOrigin', '无模板来源');

  async function runDetailAction(operation: () => Promise<void>) {
    const request = detailRequest.current;
    const account = accountGeneration.current;
    setActionError('');
    try { await operation(); } catch (cause) {
      if (mounted.current && account === accountGeneration.current && request === detailRequest.current) setActionError(errorText(cause));
    }
  }

  return (
    <section className="module-page workspace-spaces" data-spaces aria-labelledby="workspace-spaces-title">
      <SharedModuleHeader
        title={t('sidebar.workspace', '工作空间')}
        titleId="workspace-spaces-title"
        actions={<>
          <WorkspaceAction label={t('ws.from_template')} marker="from-template" onClick={() => setTemplatePicker(true)} />
          <WorkspaceAction label={t('ws.create_space')} role="primary" marker="new-space" onClick={() => setSetup({})} />
          <Button size="sm" iconOnly icon="refresh" label={t('rendererNext.refresh', '刷新')}
            attrs={{ 'data-spaces-refresh': '' }} onClick={() => void loadList()} disabled={state === 'loading'} />
        </>}
      />

      <div className="workspace-spaces-body">
        {state === 'loading' && <div className="state-row" role="status" data-spaces-status="loading"><Icon name="loader" />{t('rendererNext.spaces.loading', '正在读取空间…')}</div>}
        {state === 'error' && (
          <div className="state-card plugin-error" role="alert" data-spaces-status="error">
            <Icon name="x-circle" />
            <div><strong>{t('rendererNext.spaces.failed', '读取空间失败')}</strong><p>{error}</p></div>
            <button type="button" className="text-button" data-spaces-retry onClick={() => void loadList()}>{t('rendererNext.retry', '重试')}</button>
          </div>
        )}
        {state === 'ready' && !spaces.length && (
          <div className="empty-thread" data-spaces-status="empty">
            <Icon name="folder" />
            <h3>{t('rendererNext.spaces.empty', '还没有空间')}</h3>
          </div>
        )}
        {state === 'ready' && spaces.length > 0 && (
          <div className="workspace-spaces-layout" data-space-selected={Boolean(selectedId)}>
          <nav ref={list} className="workspace-space-list" aria-label={t('rendererNext.spaces.list', '空间列表')}>
            {spaces.map((space) => (
              <button key={space.space_id} type="button" className="workspace-space-card"
                data-space-id={space.space_id} aria-current={selectedId === space.space_id ? 'true' : undefined}
                onClick={() => void selectSpace(space.space_id)}>
                <span className="workspace-space-icon"><Icon name="folder" /></span>
                <span className="workspace-space-copy">
                  <strong title={spaceName(space, t)}>{spaceName(space, t)}</strong>
                  {(space.description || space.sustained_outcome) && <span className="workspace-space-excerpt">
                    {space.description || space.sustained_outcome}
                  </span>}
                  <span className="workspace-space-meta">
                    {typeof space.agent_count === 'number' && <span>{t('rendererNext.spaces.agents', '{count} 个智能体', { count: space.agent_count })}</span>}
                    {space.updated_at && <span title={displayDate(space.updated_at, lang)}>{displayDate(space.updated_at, lang, true)}</span>}
                  </span>
                </span>
                {selectedId === space.space_id && <Icon name="check" />}
              </button>
            ))}
          </nav>

          <section ref={detailPanel} tabIndex={-1} className="workspace-space-detail" data-space-detail
            aria-label={t('rendererNext.spaces.detail', '空间详情')}>
            {selectedId && <button type="button" className="text-button workspace-space-back" data-space-back onClick={returnToList}>
              <Icon name="chevron-left" />{t('rendererNext.nav.backToSpaces', '返回空间列表')}
            </button>}
            {!selectedId && <SharedEmptyState title={t('rendererNext.spaces.select')} />}
            {selectedId && detailState === 'loading' && <div className="state-row" role="status"><Icon name="loader" />{t('rendererNext.spaces.detailLoading', '正在读取空间详情…')}</div>}
            {selectedId && detailState === 'error' && (
              <div className="state-card plugin-error" role="alert" data-space-status="error">
                <Icon name="x-circle" />
                <div><strong>{t('rendererNext.spaces.detailFailed', '读取空间详情失败')}</strong><p>{detailError}</p></div>
                <button type="button" className="text-button" data-space-retry onClick={() => void selectSpace(selectedId)}>{t('rendererNext.retry', '重试')}</button>
              </div>
            )}
            {selectedId && detailState === 'ready' && detail && (
              <>
                <div className="workspace-space-heading">
                  <div className="workspace-space-title">
                    <h2>{spaceName(detail.space, t)}</h2>
                    <Badge label={detail.space.space_type
                      ? t(`ws.space_type.${detail.space.space_type}`, detail.space.space_type) : t('rendererNext.spaces.space', '空间')} />
                  </div>
                  <div className="workspace-spaces-actions">
                    {onStartTask && <Button size="sm" role="primary" icon="plus" label={t('rendererNext.spaces.startTask')}
                      attrs={{ 'data-workspace-action': 'start-space-task' }} onClick={() => setDetailAction({ kind: 'start' })} />}
                    <Button size="sm" iconOnly icon="folder-open" label={t('rendererNext.spaces.openDirectory')}
                      attrs={{ 'data-workspace-action': 'open-space-directory' }}
                      onClick={() => void runDetailAction(() => openWorkspaceDirectory(selectedId))} />
                    <Button size="sm" iconOnly icon="settings" label={t('rendererNext.workspaceSetup.edit')}
                      attrs={{ 'data-workspace-action': 'edit-space' }} onClick={() => setSetup({ initial: detail.space })} />
                  </div>
                </div>
                {summary && <p className="workspace-space-summary">{summary}</p>}
                <dl className="workspace-space-facts">
                  <div><dt>{t('rendererNext.spaces.origin', '来源')}</dt><dd data-space-origin>{sourceLabel}</dd></div>
                  {primaryRole && <div><dt>{t('ws.primary_role')}</dt>
                    <dd>{t('ws.role_template.' + primaryRole + '.name', primaryRole)}</dd></div>}
                  {Boolean(detail.space.secondary_template_ids?.length) && <div><dt>{t('ws.secondary_role')}</dt>
                    <dd>{detail.space.secondary_template_ids?.map(id => t('ws.role_template.' + id + '.name', id)).join(' · ')}</dd></div>}
                  {detail.space.extra_agents && <div><dt>{t('rendererNext.assistants')}</dt><dd>{detail.space.extra_agents.length}</dd></div>}
                  {typeof skillCount === 'number' && <div><dt>{t('connections.tab.skills')}</dt><dd>{skillCount}</dd></div>}
                  <div><dt>{t('rendererNext.spaces.project', '项目关联')}</dt><dd>{projectLinked ? t('rendererNext.spaces.projectLinked', '已绑定本地项目目录（路径不显示）') : t('rendererNext.spaces.projectLocal', '使用空间内部工作区')}</dd></div>
                  <div><dt>{t('rendererNext.spaces.updated', '更新')}</dt><dd>{displayDate(detail.space.updated_at, lang)}</dd></div>
                  <div className="workspace-space-access"><dt>{t('rendererNext.spaces.assistantAccess', '助手使用范围')}</dt>
                  <dd>
                    {detail.space.assistant_access === 'account'
                      ? t('rendererNext.spaces.accountAccess', '允许复用账号可用助手')
                      : t('rendererNext.spaces.workspaceAccess', '使用空间配置的助手')}
                    {!detail.space.shared && <Button role="ghost" size="sm"
                      label={detail.space.assistant_access === 'account'
                        ? t('rendererNext.spaces.useWorkspaceAccess', '改用空间助手名单')
                        : t('rendererNext.spaces.useAccountAccess', '允许复用账号助手')}
                      onClick={() => void runDetailAction(async () => {
                        const space = await updateWorkspace(selectedId, {
                          assistant_access: detail.space.assistant_access === 'account' ? 'workspace' : 'account',
                        });
                        setDetail(old => old?.space.space_id === space.space_id ? { ...old, space } : old);
                      })} />}
                  </dd></div>
                  {detail.space.instructions && <div className="workspace-space-instructions"><dt>{t('rendererNext.spaces.instructions', '说明摘要')}</dt>
                    <dd>{detail.space.instructions.slice(0, 300)}</dd></div>}
                </dl>
                <details className="workspace-space-summary">
                  <summary>{t('rendererNext.spaces.presetReview', '查看旧空间预设')}</summary>
                  <p>{t('rendererNext.spaces.presetReviewHint', '以下配置仍保留在原空间。可参照这些内容配置助手，项目资料和会话继续保留原归属。')}</p>
                  <dl className="plugin-facts">
                    <dt>{t('ws.primary_role')}</dt>
                    <dd>{primaryRole ? t('ws.role_template.' + primaryRole + '.name', primaryRole) : '—'}</dd>
                    <dt>{t('ws.secondary_role')}</dt>
                    <dd>{detail.space.secondary_template_ids?.join(' · ') || '—'}</dd>
                    <dt>{t('rendererNext.assistants')}</dt>
                    <dd>{detail.space.extra_agents?.join(' · ') || '—'}</dd>
                    <dt>{t('connections.tab.skills')}</dt>
                    <dd>{detail.space.extra_skills?.join(' · ') || '—'}</dd>
                  </dl>
                </details>
                <div className="workspace-space-conversations">
                  <SharedTabs label={t('rendererNext.spaces.detail')} value={tab} className="workspace-detail-tabs"
                    items={(['tasks', 'artifacts', 'assets'] as const).map(kind => ({ value: kind,
                      label: t(kind === 'tasks' ? 'rendererNext.spaces.tasks' : 'ws.tab_' + kind),
                      attrs: { 'data-workspace-tab': kind, id: tabPanelId + '-' + kind, 'aria-controls': tabPanelId },
                    }))}
                    onChange={kind => { setActionError(''); if (kind !== 'tasks') setCollectionState('loading'); setTab(kind); }} />
                  <div id={tabPanelId} role="tabpanel" aria-labelledby={tabPanelId + '-' + tab}>
                  {actionError && <p className="plugin-install-error" role="alert">{actionError}</p>}
                  {tab === 'tasks' && tasksState === 'loading' && <div className="state-row" role="status">{t('rendererNext.spaces.tasksLoading')}</div>}
                  {tab === 'tasks' && tasksState === 'error' && <div className="plugin-install-error" role="alert">
                    {t('rendererNext.spaces.tasksFailed')}
                    <WorkspaceAction label={t('rendererNext.retry')} marker="retry-space-tasks" onClick={() => void selectSpace(selectedId)} />
                  </div>}
                  {tab === 'tasks' && tasksState === 'ready' && !spaceTasks.length && <SharedEmptyState title={t('rendererNext.spaces.tasksEmpty')} />}
                  {tab === 'tasks' && tasksState === 'ready' && spaceTasks.map((task) => (
                    <div className="workspace-conversation-row" key={task.taskId} data-space-task-id={task.taskId}>
                      <WorkspaceAction label={runCenterTaskTitle(task, t)} marker="open-space-task" disabled={!onOpenTask}
                        onClick={() => onOpenTask?.(task.taskId)} />
                      <span className="workspace-space-meta">
                        <span className="rc-status-pill" data-tone={taskTone(task)}>{taskStatusLabel(t, task)}</span>
                        {(() => {
                          const actorId = task.agentId || (task.conversationId ? conversationAgents.get(task.conversationId) : undefined);
                          return actorId ? <span>{taskAgents.get(actorId) ?? actorId}</span> : null;
                        })()}
                        {Boolean(task.childCount) && <span>{t('rendererNext.runCenter.taskSubtasks', '{count} 个子步骤', { count: task.childCount ?? 0 })}</span>}
                        {Boolean(task.deliverableCount) && <span>{t('rendererNext.runCenter.runArtifacts', '{count} 份产物', { count: task.deliverableCount ?? 0 })}</span>}
                        <span>{displayDate(task.updatedAt, lang)}</span>
                      </span>
                    </div>
                  ))}
                  {tab !== 'tasks' && collectionState === 'loading' && <p className="state-row" role="status">{t('common.loading')}</p>}
                  {tab !== 'tasks' && collectionState === 'error' && <div className="plugin-install-error" role="alert">
                    {t('rendererNext.spaces.detailFailed')}
                    <WorkspaceAction label={t('rendererNext.retry')} marker="retry-space-collection" onClick={() => setCollectionRevision(value => value + 1)} />
                  </div>}
                  {tab === 'artifacts' && collectionState === 'ready' && (artifacts.length ? artifacts.map((artifact, index) => (
                    <div className="workspace-conversation-row" key={artifact.path || artifact.artifactId || index}>
                      <WorkspaceAction label={artifact.name} marker="open-space-artifact" disabled={!artifact.path && !artifact.artifactId}
                        onClick={() => void runDetailAction(() => openWorkspaceArtifact(selectedId, artifact))} />
                      <span>{artifact.time ? displayDate(new Date(artifact.time * 1000).toISOString(), lang) : ''}</span>
                    </div>
                  )) : <SharedEmptyState title={t('ws.artifacts_empty')} />)}
                  {tab === 'assets' && collectionState === 'ready' && (assets.length ? assets.map(asset => (
                    <div className="workspace-conversation-row" key={asset.id}>
                      <WorkspaceAction label={asset.title || t('ws.untitled_asset')} marker="open-space-asset"
                        onClick={() => setDetailAction({ kind: 'asset', asset })} />
                      <span>{t('ws.asset_type.' + asset.type, asset.type)}</span>
                    </div>
                  )) : <SharedEmptyState title={t('ws.assets_empty')} />)}
                  </div>
                </div>
              </>
            )}
          </section>
          </div>
        )}
      </div>
      {templatePicker && <WorkspaceTemplatePicker t={t} accountGeneration={accountGeneration} onClose={() => setTemplatePicker(false)}
        onChoose={selection => { setTemplatePicker(false); setSetup({ selection }); }} />}
      {setup && <WorkspaceSetupDialog initial={setup.initial} selection={setup.selection}
        t={t} lang={lang} accountGeneration={accountGeneration} onClose={() => setSetup(undefined)} onSaved={space => {
          setSetup(undefined);
          setSpaces(current => current.some(row => row.space_id === space.space_id)
            ? current.map(row => row.space_id === space.space_id ? { ...row, ...space } : row) : [...current, space]);
          setState('ready');
          void selectSpace(space.space_id);
          void loadList(true);
          onChanged();
        }} />}
      {selectedId && detailAction?.kind === 'asset' && <WorkspaceAssetDetails asset={detailAction.asset}
        t={t} onClose={() => setDetailAction(undefined)} />}
      {selectedId && detailAction?.kind === 'start' && onStartTask && <WorkspaceStartTask spaceId={selectedId}
        t={t} accountGeneration={accountGeneration} onStartTask={onStartTask} onClose={() => setDetailAction(undefined)} />}
    </section>
  );
}
