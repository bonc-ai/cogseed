import { useCallback, useEffect, useId, useRef, useState } from 'react';
import {
  getSpace, listSpaceConversations, listSpaces, listWorkspaceArtifacts, listWorkspaceAssets, openWorkspaceArtifact,
  openWorkspaceDirectory, type SpaceConversation, type SpaceItem, type SpaceOrigin, type WorkspaceArtifact, type WorkspaceAsset,
} from '../api/spaces';
import type { WorkspaceTemplateSelection } from '../api/workspaceTemplates';
import type { useI18n } from '../i18n';
import { Icon } from './Icon';
import { WorkspaceAction } from './WorkspaceConfiguration';
import { WorkspaceSetupDialog } from './WorkspaceSetupDialog';
import { WorkspaceTemplatePicker } from './WorkspaceTemplatePicker';
import { WorkspaceAssetDetails, WorkspaceStartTask, WorkspaceTaskHistory } from './WorkspaceDetailDialogs';
import { SharedTabs } from './SharedPageParts';

type T = ReturnType<typeof useI18n>['t'];
type LoadState = 'loading' | 'ready' | 'error';
type WorkspaceTab = 'tasks' | 'artifacts' | 'assets';
type DetailAction = { kind: 'task'; task: SpaceConversation } | { kind: 'asset'; asset: WorkspaceAsset } | { kind: 'start' };

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function spaceName(space: SpaceItem, t: T): string {
  return space.name || t('rendererNext.spaces.unnamed', '未命名空间');
}

function displayDate(value: string | undefined, lang: string): string {
  if (!value) return '';
  const at = Date.parse(value);
  if (!Number.isFinite(at)) return value;
  return new Date(at).toLocaleString(lang);
}

export function WorkspaceSpaces({ t, lang, accountGeneration, onChanged, onStartTask }: {
  t: T;
  lang: string;
  accountGeneration: { current: number };
  onChanged: () => void;
  onStartTask?: (assistantId: string, spaceId: string) => Promise<void>;
}) {
  const [spaces, setSpaces] = useState<SpaceItem[]>([]);
  const [state, setState] = useState<LoadState>('loading');
  const [error, setError] = useState('');
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [detail, setDetail] = useState<{ space: SpaceItem; origin?: SpaceOrigin } | null>(null);
  const [conversations, setConversations] = useState<SpaceConversation[]>([]);
  const [detailState, setDetailState] = useState<LoadState>('loading');
  const [detailError, setDetailError] = useState('');
  const [conversationsState, setConversationsState] = useState<LoadState>('loading');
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
    setConversations([]);
    setDetailState('loading');
    setConversationsState('loading');
    setDetailError('');
    if (matchMedia('(max-width: 800px)').matches) requestAnimationFrame(() => detailPanel.current?.focus());
    const current = () => request === detailRequest.current && mounted.current && account === accountGeneration.current;
    void listSpaceConversations(spaceId).then(result => {
      if (!current()) return;
      setConversations(result.conversations);
      setConversationsState('ready');
    }, () => { if (current()) setConversationsState('error'); });
    try {
      const resource = await getSpace(spaceId);
      if (!current()) return;
      if (resource.space.space_id !== spaceId) throw new Error(t('rendererNext.spaces.detailFailed', '读取空间详情失败'));
      setDetail(resource);
      setDetailState('ready');
    } catch (cause) {
      if (!current()) return;
      setDetail(null);
      setConversations([]);
      setDetailError(errorText(cause));
      setDetailState('error');
      setConversationsState('error');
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
    <section className="workspace-spaces" data-spaces aria-labelledby="workspace-spaces-title">
      <header className="plugin-header">
        <div>
          <p className="eyebrow">{t('sidebar.workspace', '空间中心')}</p>
          <h2 id="workspace-spaces-title">{t('rendererNext.spaces.title', '我的空间')}</h2>
        </div>
        <div className="workspace-spaces-actions">
          <WorkspaceAction label={t('ws.from_template')} marker="from-template" onClick={() => setTemplatePicker(true)} />
          <WorkspaceAction label={t('ws.create_space')} role="primary" marker="new-space" onClick={() => setSetup({})} />
          <button type="button" className="icon-button" data-spaces-refresh aria-label={t('rendererNext.refresh', '刷新')}
            title={t('rendererNext.refresh', '刷新')} onClick={() => void loadList()} disabled={state === 'loading'}>
            <Icon name="refresh" />
          </button>
        </div>
      </header>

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
              <button key={space.space_id} type="button" className={`workspace-space-card${selectedId === space.space_id ? ' is-selected' : ''}`}
                data-space-id={space.space_id} aria-current={selectedId === space.space_id ? 'true' : undefined}
                onClick={() => void selectSpace(space.space_id)}>
                <span className="workspace-space-icon"><Icon name="folder" /></span>
                <span className="workspace-space-copy">
                  <strong>{spaceName(space, t)}</strong>
                  <span>{space.description || space.sustained_outcome || t('rendererNext.spaces.noDescription', '无摘要')}</span>
                  <span className="workspace-space-meta">
                    {typeof space.agent_count === 'number' && <span>{t('rendererNext.spaces.agents', '{count} 个智能体', { count: space.agent_count })}</span>}
                    {space.updated_at && <span>{displayDate(space.updated_at, lang)}</span>}
                  </span>
                </span>
              </button>
            ))}
          </nav>

          <section ref={detailPanel} tabIndex={-1} className="plugin-detail workspace-space-detail" data-space-detail
            aria-label={t('rendererNext.spaces.detail', '空间详情')}>
            {selectedId && <button type="button" className="text-button workspace-space-back" data-space-back onClick={returnToList}>
              <Icon name="chevron-left" />{t('rendererNext.nav.backToSpaces', '返回空间列表')}
            </button>}
            {!selectedId && <p className="section-empty">{t('rendererNext.spaces.select', '选择一个空间查看真实详情。')}</p>}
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
                <div className="plugin-detail-head">
                  <h3>{spaceName(detail.space, t)}</h3>
                  <span className="plugin-status">{detail.space.space_type
                    ? t(`ws.space_type.${detail.space.space_type}`, detail.space.space_type) : t('rendererNext.spaces.space', '空间')}</span>
                </div>
                <div className="workspace-spaces-actions">
                  <WorkspaceAction label={t('rendererNext.workspaceSetup.edit')} marker="edit-space"
                    onClick={() => setSetup({ initial: detail.space })} />
                  {onStartTask && <WorkspaceAction label={t('rendererNext.spaces.startTask')} marker="start-space-task" role="primary"
                    onClick={() => setDetailAction({ kind: 'start' })} />}
                  <WorkspaceAction label={t('rendererNext.spaces.openDirectory')} marker="open-space-directory"
                    onClick={() => void runDetailAction(() => openWorkspaceDirectory(selectedId))} />
                </div>
                <p className="section-empty">{detail.space.description || detail.space.sustained_outcome || t('rendererNext.spaces.noDescription', '无摘要')}</p>
                <dl className="plugin-facts">
                  <dt>{t('rendererNext.spaces.origin', '来源')}</dt><dd data-space-origin>{sourceLabel}</dd>
                  {primaryRole && <><dt>{t('ws.primary_role')}</dt>
                    <dd>{t('ws.role_template.' + primaryRole + '.name', primaryRole)}</dd></>}
                  {Boolean(detail.space.secondary_template_ids?.length) && <><dt>{t('ws.secondary_role')}</dt>
                    <dd>{detail.space.secondary_template_ids?.map(id => t('ws.role_template.' + id + '.name', id)).join(' · ')}</dd></>}
                  {detail.space.extra_agents && <><dt>{t('rendererNext.assistants')}</dt><dd>{detail.space.extra_agents.length}</dd></>}
                  {typeof (selected?.skill_count ?? selected?.extra_skills?.length) === 'number' &&
                    <><dt>{t('connections.tab.skills')}</dt><dd>{selected?.skill_count ?? selected?.extra_skills?.length}</dd></>}
                  <dt>{t('rendererNext.spaces.project', '项目关联')}</dt><dd>{projectLinked ? t('rendererNext.spaces.projectLinked', '已绑定本地项目目录（路径不显示）') : t('rendererNext.spaces.projectLocal', '使用空间内部工作区')}</dd>
                  {detail.space.instructions && <><dt>{t('rendererNext.spaces.instructions', '说明摘要')}</dt><dd className="workspace-space-summary">{detail.space.instructions.slice(0, 300)}</dd></>}
                  <dt>{t('rendererNext.spaces.updated', '更新')}</dt><dd>{displayDate(detail.space.updated_at, lang)}</dd>
                </dl>
                <div className="workspace-space-conversations">
                  <SharedTabs label={t('rendererNext.spaces.detail')} value={tab} className="workspace-detail-tabs"
                    items={(['tasks', 'artifacts', 'assets'] as const).map(kind => ({ value: kind,
                      label: t(kind === 'tasks' ? 'rendererNext.spaces.tasks' : 'ws.tab_' + kind),
                      attrs: { 'data-workspace-tab': kind, id: tabPanelId + '-' + kind, 'aria-controls': tabPanelId },
                    }))}
                    onChange={kind => { setActionError(''); if (kind !== 'tasks') setCollectionState('loading'); setTab(kind); }} />
                  <div id={tabPanelId} role="tabpanel" aria-labelledby={tabPanelId + '-' + tab}>
                  {actionError && <p className="plugin-install-error" role="alert">{actionError}</p>}
                  {tab === 'tasks' && conversationsState === 'loading' && <div className="state-row" role="status">{t('rendererNext.spaces.tasksLoading')}</div>}
                  {tab === 'tasks' && conversationsState === 'error' && <div className="plugin-install-error" role="alert">
                    {t('rendererNext.spaces.tasksFailed')}
                    <WorkspaceAction label={t('rendererNext.retry')} marker="retry-space-tasks" onClick={() => void selectSpace(selectedId)} />
                  </div>}
                  {tab === 'tasks' && conversationsState === 'ready' && !conversations.length && <p className="section-empty">{t('rendererNext.spaces.tasksEmpty')}</p>}
                  {tab === 'tasks' && conversationsState === 'ready' && conversations.map((conversation) => (
                    <div className="workspace-conversation-row" key={conversation.conversation_id} data-space-conversation-id={conversation.conversation_id}>
                      <WorkspaceAction label={conversation.title || t('rendererNext.spaces.untitledTask')} marker="open-space-task"
                        onClick={() => setDetailAction({ kind: 'task', task: conversation })} />
                      <span className="workspace-space-meta">
                        {conversation.processing && <span>{t('rendererNext.spaces.processing', '进行中')}</span>}
                        <span>{displayDate(conversation.updated_at || conversation.last_active_at || conversation.created_at, lang)}</span>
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
                  )) : <p className="section-empty">{t('ws.artifacts_empty')}</p>)}
                  {tab === 'assets' && collectionState === 'ready' && (assets.length ? assets.map(asset => (
                    <div className="workspace-conversation-row" key={asset.id}>
                      <WorkspaceAction label={asset.title || t('ws.untitled_asset')} marker="open-space-asset"
                        onClick={() => setDetailAction({ kind: 'asset', asset })} />
                      <span>{t('ws.asset_type.' + asset.type, asset.type)}</span>
                    </div>
                  )) : <p className="section-empty">{t('ws.assets_empty')}</p>)}
                  </div>
                </div>
              </>
            )}
          </section>
        </div>
      )}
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
      {selectedId && detailAction?.kind === 'task' && <WorkspaceTaskHistory task={detailAction.task} spaceId={selectedId}
        t={t} accountGeneration={accountGeneration} onClose={() => setDetailAction(undefined)} />}
      {selectedId && detailAction?.kind === 'asset' && <WorkspaceAssetDetails asset={detailAction.asset}
        t={t} onClose={() => setDetailAction(undefined)} />}
      {selectedId && detailAction?.kind === 'start' && onStartTask && <WorkspaceStartTask spaceId={selectedId}
        t={t} accountGeneration={accountGeneration} onStartTask={onStartTask} onClose={() => setDetailAction(undefined)} />}
    </section>
  );
}
