import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import {
  createCustomSkill, createSkillFromDir, createSkillFromUrl, getGlobalSkillRootsEnabled,
  listConnectors, listOpenSkills, listSkills, pickSkillImportDir, removeSkillPackage, setConnectorEnabled,
  setGlobalSkillRootsEnabled, setSkillEnabled, updateCustomSkill,
  type Connector, type OpenSkill, type Skill,
} from '../api/connections';
import {
  createCustomAgent, getAgentDetail, listAgentSkillOwners, updateCustomAgent,
  type AgentSkillOwner, type AgentSummary,
} from '../api/agents';
import {
  marketplaceUpdateAvailable, readInstalledMarketplaceState, readMarketplaceCatalog,
  setMarketplaceContentEnabled, uninstallMarketplaceContent,
  type MarketplaceCatalogRow, type MarketplaceInstalledMap,
} from '../api/marketplace';
import type { useI18n } from '../i18n';
import { Avatar } from './Avatar';
import { formatDay, skillSecurityCounts, skillVerdictKey, withheldHintKey } from '../securityView';
import { useConnectorSetup } from './ConnectorSetup';
import { Button, Checkbox, Field, SharedField } from './SharedFormControls';
import { SharedModuleHeader, SharedSegments, SharedTabs, StatusPill } from './SharedPageParts';
import { ContactsDialog } from './ContactsDialog';
import { ExternalAgentsCatalog } from './ExternalAgentsCatalog';
import { Icon } from './Icon';
import { MarketplaceCatalog } from './MarketplaceCatalog';
import { MessagingCatalog } from './MessagingCatalog';
import { PluginManager } from './PluginManager';
import './connections-subviews.css';
import { SkillContributionDialog } from './SkillContributionDialog';
import { MyContributionsDialog } from './MyContributionsDialog';
import { AgentContributionDialog } from './AgentContributionDialog';
import { SkillFilesDialog } from './SkillFilesDialog';
import { SkillVersionsDialog } from './SkillVersionsDialog';

type T = ReturnType<typeof useI18n>['t'];
type LoadState = 'loading' | 'ready' | 'error';
type CatalogView = 'all' | 'mine' | 'installed';
const tabs = ['agents', 'external', 'mcp', 'plugins', 'skills', 'touchpoints'] as const;
type Tab = typeof tabs[number];
const TOOL_PREVIEW_LIMIT = 8;

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function dependentAgentNames(skill: Skill, owners: AgentSkillOwner[]): string[] {
  const refs = new Set([skill.id, skill.name].map(value => value.trim()).filter(Boolean));
  const names: string[] = [];
  for (const owner of owners) {
    if (!(owner.skill_list || []).some(ref => refs.has(ref.trim()))) continue;
    const name = owner.name || owner.agent_id;
    if (name && !names.includes(name)) names.push(name);
  }
  return names;
}

function connectorStatus(connector: Connector, t: T): string {
  const kind = connector.status?.kind || 'unknown';
  return t(`rendererNext.connections.connectorStatus.${kind}`, kind);
}

function connectorOrigin(connector: Connector, t: T): string {
  return connector.origin === 'custom'
    ? t('rendererNext.connections.origin.custom', '自定义')
    : t('rendererNext.connections.origin.catalog', '内置/平台');
}

function skillOrigin(skill: Skill, t: T): string {
  if (skill.bundled) return t('rendererNext.connections.skillOrigin.builtin', '内置');
  if (skill.source === 'marketplace') return t('rendererNext.connections.skillOrigin.platform', '平台');
  if (skill.source === 'custom') return t('rendererNext.connections.skillOrigin.custom', '自定义');
  if (skill.source === 'system') return t('rendererNext.connections.skillOrigin.system', '系统');
  return skill.source;
}

function skillStatus(skill: Skill, t: T): string {
  if (!skill.enabled) return t('rendererNext.connections.disabled', '已停用');
  if (skill.security?.status) {
    return t(`rendererNext.connections.security.${skill.security.status}`, skill.security.status);
  }
  if (skill.status) return skill.status;
  return t('rendererNext.connections.enabled', '已启用');
}

export function ConnectionsCatalog({
  t, lang, accountGeneration, agents, agentsState, catalogLoaded, onRefreshAgents, availableAgentIds, onOpenAssistant,
  initialTab, initialPackage, onOpenEducation, onEducationSignIn, onOpenSecurity,
}: {
  t: T;
  lang: string;
  accountGeneration: { current: number };
  agents: AgentSummary[];
  agentsState: 'idle' | LoadState;
  catalogLoaded: boolean;
  onRefreshAgents: () => Promise<void>;
  availableAgentIds: Set<string>;
  onOpenAssistant: (id: string) => void;
  initialTab?: Tab;
  initialPackage?: string;
  onOpenEducation: (id: string) => void;
  onEducationSignIn: () => Promise<void>;
  onOpenSecurity?: (skillId?: string) => void;
}) {
  const [tab, setTab] = useState<Tab>(initialTab ?? (initialPackage ? 'plugins' : 'agents'));
  const [agentsView, setAgentsView] = useState<CatalogView>('all');
  const [skillsView, setSkillsView] = useState<CatalogView>('all');
  const [catalogRevision, setCatalogRevision] = useState(0);
  const onCatalogChanged = useCallback(() => {
    setCatalogRevision(value => value + 1);
    void onRefreshAgents();
  }, [onRefreshAgents]);
  const items = useMemo(() => tabs.map(value => ({
    value,
    label: value === 'external' ? t('rendererNext.externalAgents.title', '外接智能体') : t(`connections.tab.${value}`, value),
    attrs: {
      id: `connections-catalog-tab-${value}`,
      'aria-controls': 'connections-catalog-panel',
      'data-bot-connections-tab': value,
    },
  })), [t]);
  const agentsViewItems = useMemo(() => ([
    { value: 'all' as const, label: t('rendererNext.connections.viewAll', '全部'), attrs: { 'data-agents-view': 'all' } },
    { value: 'mine' as const, label: t('rendererNext.connections.viewMine', '我的'), attrs: { 'data-agents-view': 'mine' } },
    { value: 'installed' as const, label: t('rendererNext.connections.viewInstalled', '已安装'), attrs: { 'data-agents-view': 'installed' } },
  ]), [t]);
  const skillsViewItems = useMemo(() => ([
    { value: 'all' as const, label: t('rendererNext.connections.viewAll', '全部'), attrs: { 'data-skills-view': 'all' } },
    { value: 'mine' as const, label: t('rendererNext.connections.viewMine', '我的'), attrs: { 'data-skills-view': 'mine' } },
    { value: 'installed' as const, label: t('rendererNext.connections.viewInstalled', '已安装'), attrs: { 'data-skills-view': 'installed' } },
  ]), [t]);

  const title = t('rendererNext.nav.connections', '连接与技能');
  return (
    <section className="module-layout module-layout--top-tabs connections-page" data-connections-page>
      <SharedModuleHeader
        title={title}
        tabs={<SharedTabs label={title} value={tab} items={items} onChange={setTab} className="connections-tabs" />}
      />
      <div id="connections-catalog-panel" className="module-content" role="tabpanel" aria-labelledby={`connections-catalog-tab-${tab}`}
        data-bot-connections-panel={tab}>
        {tab === 'agents' && <div className="plugin-page">
          <div className="connections-toolbar agents-view-toolbar">
            <SharedSegments label={t('rendererNext.connections.agentsViewLabel', '智能体视图')} value={agentsView}
              items={agentsViewItems} onChange={setAgentsView} />
            <Button size="sm" iconOnly icon="refresh" label={t('common.refresh', '刷新')}
              attrs={{ 'data-connections-agents-refresh': '' }}
              onClick={() => void onRefreshAgents()} disabled={agentsState === 'loading'} />
          </div>
          {agentsView === 'all' && <>
            {agentsState === 'loading' && <p className="state-row" role="status">{t('rendererNext.loadingAssistants', '正在读取助手目录…')}</p>}
            {agentsState === 'error' && <p className="state-row" role="alert">{t('rendererNext.assistantLoadFailed', '无法读取助手')}</p>}
            {agentsState === 'ready' && (agents.length ? <ul className="agent-directory">
              {agents.map(agent => <li key={agent.agent_id} data-connection-agent-id={agent.agent_id}>
                <Avatar identity={agent} size={34} catalogLoaded={catalogLoaded} />
                <strong>{agent.name}</strong>
                {availableAgentIds.has(agent.agent_id) && <Button size="sm" role="ghost"
                  label={t('rendererNext.nav.openConversation', '打开助手')}
                  onClick={() => onOpenAssistant(agent.agent_id)} />}
              </li>)}
            </ul> : <p className="state-row">{t('rendererNext.noAssistants', '还没有助手')}</p>)}
          </>}
          {agentsView === 'mine' && <MyAgentsView t={t} lang={lang} agents={agents} agentsState={agentsState}
            catalogLoaded={catalogLoaded} availableAgentIds={availableAgentIds} onOpenAssistant={onOpenAssistant}
            onRefreshAgents={onRefreshAgents} />}
          {agentsView === 'installed' && <InstalledAgentsView t={t} agents={agents} agentsState={agentsState}
            catalogLoaded={catalogLoaded} onRefreshAgents={onRefreshAgents} />}
        </div>}
        {tab === 'agents' && agentsView === 'all' && <MarketplaceCatalog kind="agent" t={t} lang={lang}
          accountGeneration={accountGeneration} onContentChanged={onCatalogChanged} />}
        {tab === 'external' && <ExternalAgentsCatalog t={t} accountGeneration={accountGeneration} onRefreshAgents={onRefreshAgents} />}
        {tab === 'plugins' && <PluginManager t={t} lang={lang} initialPackage={initialPackage}
          onOpenEducation={onOpenEducation} onEducationSignIn={onEducationSignIn} />}
        {tab === 'touchpoints' && <MessagingCatalog t={t} accountGeneration={accountGeneration} />}
        {tab === 'mcp' && <McpCatalog t={t} accountGeneration={accountGeneration} />}
        {tab === 'skills' && <div className="catalog-view-switch">
          <SharedSegments label={t('rendererNext.connections.skillsViewLabel', '技能视图')} value={skillsView}
            items={skillsViewItems} onChange={setSkillsView} />
        </div>}
        {tab === 'skills' && skillsView === 'all' && <SkillsCatalog key={catalogRevision} t={t} lang={lang}
          accountGeneration={accountGeneration} onOpenSecurity={onOpenSecurity} />}
        {tab === 'skills' && skillsView === 'all' && <MarketplaceCatalog kind="skill" t={t} lang={lang}
          accountGeneration={accountGeneration} onContentChanged={onCatalogChanged} />}
        {tab === 'skills' && skillsView === 'mine' && <MySkillsView t={t} lang={lang}
          accountGeneration={accountGeneration} />}
        {tab === 'skills' && skillsView === 'installed' && <InstalledSkillsView t={t} lang={lang}
          accountGeneration={accountGeneration} onContentChanged={onCatalogChanged} />}
      </div>
    </section>
  );
}

function ToggleConfirm({ t, kind, name, next, busy, error, dependents, onCancel, onConfirm }: {
  t: T; kind: 'connector' | 'skill'; name: string; next: boolean; busy: boolean; error: string;
  dependents?: string[];
  onCancel: () => void; onConfirm: () => void;
}) {
  const noun = kind === 'connector'
    ? t('rendererNext.connections.connectorNoun', '连接器')
    : t('rendererNext.connections.skillNoun', '技能');
  const dependedBy = dependents ?? [];
  const hasDependents = kind === 'skill' && !next && dependedBy.length > 0;
  return (
    <ContactsDialog
      title={next
        ? t('rendererNext.connections.confirmEnableTitle', '启用{noun}「{name}」？', { noun, name })
        : t('rendererNext.connections.confirmDisableTitle', '停用{noun}「{name}」？', { noun, name })}
      description={hasDependents
        ? t('catalog.dependents_disable_body', '下面这些智能体在用「{name}」，停用后它们会暂时不能使用，重新启用即可恢复。', { name })
        : t('rendererNext.connections.confirmToggleDescription', '确认后只改变启用状态；不会连接、运行或修改工具与技能内容。')}
      onClose={onCancel}
      initialFocus="[data-connection-toggle-cancel]"
      footer={<>
        <Button label={t('common.cancel', '取消')} attrs={{ 'data-connection-toggle-cancel': '' }} disabled={busy} onClick={onCancel} />
        <Button role="primary" attrs={{ 'data-connection-toggle-confirm': '' }} disabled={busy} onClick={onConfirm}
          label={busy ? t('rendererNext.connections.toggling', '正在提交…') : next ? t('rendererNext.connections.enable', '启用') : t('rendererNext.connections.disable', '停用')} />
      </>}>
      <div data-connection-toggle-dialog={kind}>
        <p>{t('rendererNext.connections.toggleTarget', '目标：{name}', { name })}</p>
        {hasDependents && <p data-connection-toggle-dependents>{dependedBy.join('、')}</p>}
        {error && <p className="plugin-install-error" role="alert" data-connection-toggle-error>{error}</p>}
      </div>
    </ContactsDialog>
  );
}

function useReadList<T>(loader: () => Promise<T[]>, accountGeneration: { current: number }) {
  const [rows, setRows] = useState<T[]>([]);
  const [state, setState] = useState<LoadState>('loading');
  const [error, setError] = useState('');
  const request = useRef(0);
  const mounted = useRef(true);
  const load = useCallback(async (background = false): Promise<T[] | null> => {
    const id = ++request.current;
    const account = accountGeneration.current;
    if (!background) setState('loading');
    setError('');
    try {
      const next = await loader();
      if (!mounted.current || id !== request.current || account !== accountGeneration.current) return null;
      setRows(next);
      setState('ready');
      return next;
    } catch (cause) {
      if (!mounted.current || id !== request.current || account !== accountGeneration.current) return null;
      if (!background) {
        setRows([]);
        setError(errorText(cause));
        setState('error');
      }
      return null;
    }
  }, [accountGeneration, loader]);
  useEffect(() => {
    mounted.current = true;
    void load();
    return () => { mounted.current = false; request.current += 1; };
  }, [load]);
  return { rows, state, error, load };
}

function McpCatalog({ t, accountGeneration }: { t: T; accountGeneration: { current: number } }) {
  const loader = useCallback(() => listConnectors(), []);
  const { rows, state, error, load } = useReadList<Connector>(loader, accountGeneration);
  const setup = useConnectorSetup(t, accountGeneration, true, () => load(true));
  const available = setup.entries.filter(entry => !rows.some(item => item.id === entry.id));
  const [toggle, setToggle] = useState<{ connector: Connector; next: boolean } | null>(null);
  const [toggleBusy, setToggleBusy] = useState(false);
  const [toggleError, setToggleError] = useState('');
  const [toggleNotice, setToggleNotice] = useState('');
  const toggleLock = useRef(false);
  const alive = useRef(true);
  const [expandedTools, setExpandedTools] = useState<Set<string>>(new Set());
  const [query, setQuery] = useState('');
  const [statusFilter, setStatusFilter] = useState<'all' | 'enabled' | 'disabled'>('all');
  const enabledCount = rows.filter((row) => row.enabled !== false).length;
  const normalizedQuery = query.trim().toLocaleLowerCase();
  const filteredRows = rows.filter((connector) => {
    if (statusFilter === 'enabled' && connector.enabled === false) return false;
    if (statusFilter === 'disabled' && connector.enabled !== false) return false;
    if (!normalizedQuery) return true;
    if ((connector.display_name || '').toLocaleLowerCase().includes(normalizedQuery)) return true;
    return (connector.tools_cache || []).some(tool => tool.name.toLocaleLowerCase().includes(normalizedQuery));
  });
  const filteredAvailable = available.filter(entry =>
    !normalizedQuery || entry.display_name.toLocaleLowerCase().includes(normalizedQuery));
  useEffect(() => () => { alive.current = false; }, []);

  const confirmToggle = useCallback(async () => {
    const pending = toggle;
    if (!pending || toggleLock.current || toggleBusy) return;
    const generation = accountGeneration.current;
    const connectorId = pending.connector.id;
    const next = pending.next;
    toggleLock.current = true;
    setToggleBusy(true);
    setToggleError('');
    try {
      const result = await setConnectorEnabled(connectorId, next);
      if (!alive.current || generation !== accountGeneration.current) return;
      if (!result.ok || result.enabled !== next) {
        setToggleError(t('rendererNext.connections.toggleRejected', '宿主拒绝了这次启停。'));
        await load(true);
        return;
      }
      const readback = await load(true);
      if (!alive.current || generation !== accountGeneration.current) return;
      const row = readback?.find(connector => connector.id === connectorId);
      if (!row || (row.enabled !== false) !== next) {
        setToggleError(t('rendererNext.connections.toggleReadbackMismatch', '宿主未读回新的启用状态，未显示成功。'));
        return;
      }
      setToggle(null);
      setToggleNotice(next
        ? t('rendererNext.connections.connectorEnabledReceipt', '已读回：连接器已启用。')
        : t('rendererNext.connections.connectorDisabledReceipt', '已读回：连接器已停用。'));
    } catch (cause) {
      if (alive.current && generation === accountGeneration.current) {
        setToggleError(errorText(cause));
        await load(true);
      }
    } finally {
      toggleLock.current = false;
      if (alive.current && generation === accountGeneration.current) setToggleBusy(false);
    }
  }, [accountGeneration, load, t, toggle, toggleBusy]);
  return (
    <section className="mcp-catalog" data-mcp aria-labelledby="mcp-title">
      <header className="plugin-header">
        <h2 id="mcp-title">{t('rendererNext.connections.mcpTitle', 'MCP 与工具')}</h2>
        <div className="plugin-header-actions">
          {setup.custom}
          <Button iconOnly icon="refresh" label={t('rendererNext.refresh')} attrs={{ 'data-mcp-refresh': '' }}
            onClick={() => { void load(); setup.reload(); }} disabled={state === 'loading'} />
        </div>
      </header>
      {setup.feedback}
      {state === 'loading' && <div className="state-row" role="status" data-mcp-status="loading"><Icon name="loader" />{t('rendererNext.connections.mcpLoading', '正在读取 MCP 目录…')}</div>}
      {state === 'error' && (
        <div className="state-card plugin-error" role="alert" data-mcp-status="error">
          <Icon name="x-circle" />
          <div><strong>{t('rendererNext.connections.mcpFailed', '读取 MCP 目录失败')}</strong><p>{error}</p></div>
          <Button size="sm" role="secondary" label={t('rendererNext.retry', '重试')}
            attrs={{ 'data-mcp-retry': '' }} onClick={() => void load()} />
        </div>
      )}
      {state === 'ready' && !rows.length && !available.length && (
        <div className="empty-thread" data-mcp-status="empty">
          <Icon name="plug" />
          <h3>{t('rendererNext.connections.mcpEmpty', '还没有已安装的 MCP')}</h3>
        </div>
      )}
      {state === 'ready' && (rows.length > 0 || available.length > 0) && (
        <>
          {toggleNotice && <p className="task-continuation-ok" role="status" data-mcp-toggle-receipt>{toggleNotice}</p>}
          <div className="connections-toolbar" data-mcp-toolbar>
            <SharedField id="mcp-search" type="search"
              ariaLabel={t('rendererNext.connections.searchLabel', '搜索 MCP 与工具')}
              placeholder={t('rendererNext.connections.searchPlaceholder', '搜索 MCP 名称或工具名')}
              attrs={{ 'data-mcp-search': '' }} value={query} onChange={setQuery} />
            {rows.length > 0 && (
              <SharedSegments label={t('rendererNext.connections.filterLabel', '筛选 MCP')} value={statusFilter}
                onChange={value => setStatusFilter(value)}
                items={[
                  { value: 'all', label: t('rendererNext.connections.filterAll', '全部'), count: rows.length, attrs: { 'data-mcp-filter': 'all' } },
                  { value: 'enabled', label: t('rendererNext.connections.filterEnabled', '已启用'), count: enabledCount, attrs: { 'data-mcp-filter': 'enabled' } },
                  { value: 'disabled', label: t('rendererNext.connections.filterDisabled', '已停用'), count: rows.length - enabledCount, attrs: { 'data-mcp-filter': 'disabled' } },
                ]} />
            )}
          </div>
          {filteredRows.length > 0 && <section className="connection-section mcp-installed" aria-labelledby="mcp-installed-title">
            <div className="mcp-section-heading">
              <h3 id="mcp-installed-title">{t('rendererNext.connections.viewInstalled')}</h3>
              <span className="plugin-meta" data-mcp-count>{t('rendererNext.connections.mcpCount', '{enabled} 启用 / {total} 已安装', { enabled: enabledCount, total: rows.length })}</span>
            </div>
            {filteredRows.map((connector) => {
              const entry = setup.entries.find(item => item.id === connector.id);
              const tools = connector.tools_cache || [];
              const selectedTools = connector.enabled_subtools === null || connector.enabled_subtools === undefined
                ? tools
                : tools.filter((tool) => connector.enabled_subtools!.includes(tool.name));
              const expanded = expandedTools.has(connector.id);
              const expandable = selectedTools.length > TOOL_PREVIEW_LIMIT;
              const visibleTools = expanded ? selectedTools : selectedTools.slice(0, TOOL_PREVIEW_LIMIT);
              return (
                <article key={connector.id} className="mcp-card" data-connector-id={connector.id}>
                  <div className="plugin-detail-head">
                    <h4><Icon name="plug" />{connector.display_name}</h4>
                    <span data-connector-enabled>
                      <StatusPill tone={connector.enabled === false ? 'neutral' : 'success'}
                        label={connector.enabled === false ? t('rendererNext.connections.disabled', '已停用') : t('rendererNext.connections.enabled', '已启用')} />
                    </span>
                  </div>
                  <dl className="mcp-facts">
                    <div><dt>{t('rendererNext.connections.origin', '来源')}</dt><dd>{connectorOrigin(connector, t)}</dd></div>
                    <div><dt>{t('rendererNext.connections.status', '记录的连接状态')}</dt><dd>{connectorStatus(connector, t)}</dd></div>
                    <div><dt>{t('rendererNext.connections.tools', '工具')}</dt>
                      <dd data-connector-tool-count={selectedTools.length}>{t('rendererNext.connections.toolCount', '{count} 个', { count: selectedTools.length })}</dd></div>
                  </dl>
                  {visibleTools.length > 0 && (
                    <ul className={`mcp-tools${expanded ? ' is-expanded' : ''}`}>
                      {visibleTools.map((tool) => <li key={tool.name} data-connector-tool={tool.name}>{tool.name}</li>)}
                    </ul>
                  )}
                  {expandable && (
                    <div className="mcp-tools-toggle">
                      <Button size="sm" role="ghost" attrs={{ 'data-mcp-tools-toggle': connector.id, 'aria-expanded': String(expanded) }}
                        label={expanded
                          ? t('rendererNext.connections.toolsCollapse', '收起')
                          : t('rendererNext.connections.toolsShowAll', '展开全部 {count} 个', { count: selectedTools.length })}
                        onClick={() => setExpandedTools(previous => {
                          const next = new Set(previous);
                          if (expanded) next.delete(connector.id); else next.add(connector.id);
                          return next;
                        })} />
                    </div>
                  )}
                  <div className="connection-card-actions">
                    {entry && setup.connectButton(entry, connector)}
                    <Button size="sm" attrs={{ 'data-connector-toggle': connector.enabled === false ? 'enable' : 'disable' }}
                      disabled={toggleBusy} onClick={() => { setToggleError(''); setToggleNotice(''); setToggle({ connector, next: connector.enabled === false }); }}
                      label={t(connector.enabled === false ? 'rendererNext.connections.enable' : 'rendererNext.connections.disable')} />
                    {setup.actions(connector)}
                  </div>
                </article>
              );
            })}
          </section>}
        </>
      )}
      {state === 'ready' && statusFilter === 'all' && filteredAvailable.length > 0 && <section className="connection-section" aria-labelledby="mcp-available-title">
        <h3 id="mcp-available-title">{t('connectors.group.available')}</h3>
        <div className="mcp-list">
          {filteredAvailable.map(entry => <article key={entry.id} className="mcp-card plugin-detail-head" data-connector-entry={entry.id}>
            <h4>{entry.display_name}</h4>
            {setup.connectButton(entry)}
          </article>)}
        </div>
      </section>}
      {state === 'ready' && (rows.length > 0 || available.length > 0)
        && filteredRows.length === 0 && (statusFilter !== 'all' || filteredAvailable.length === 0) && (
        <p className="section-empty" data-mcp-status="no-match">{t('rendererNext.connections.noMatch', '没有匹配的 MCP')}</p>
      )}
      {toggle && (
        <ToggleConfirm t={t} kind="connector" name={toggle.connector.display_name} next={toggle.next}
          busy={toggleBusy} error={toggleError}
          onCancel={() => { if (!toggleBusy) { setToggle(null); setToggleError(''); } }} onConfirm={() => void confirmToggle()} />
      )}
    </section>
  );
}

function MyAgentsView({ t, lang, agents, agentsState, catalogLoaded, availableAgentIds, onOpenAssistant, onRefreshAgents }: {
  t: T;
  lang: string;
  agents: AgentSummary[];
  agentsState: 'idle' | LoadState;
  catalogLoaded: boolean;
  availableAgentIds: Set<string>;
  onOpenAssistant: (id: string) => void;
  onRefreshAgents: () => Promise<void>;
}) {
  const [creating, setCreating] = useState(false);
  const [editing, setEditing] = useState<AgentSummary | null>(null);
  const [contributing, setContributing] = useState<AgentSummary | null>(null);
  const mine = agents.filter(agent => agent.source === 'custom');
  return (
    <div data-my-agents>
      <div className="connection-card-actions">
        <Button size="sm" role="primary" label={t('agents.create_btn', '+ 创建')}
          attrs={{ 'data-my-agents-create': '' }} onClick={() => setCreating(true)} />
      </div>
      {agentsState === 'loading' && <p className="state-row" role="status">{t('rendererNext.loadingAssistants', '正在读取助手目录…')}</p>}
      {agentsState === 'error' && <p className="state-row" role="alert">{t('rendererNext.assistantLoadFailed', '无法读取助手')}</p>}
      {agentsState === 'ready' && (mine.length ? (
        <ul className="agent-directory">
          {mine.map(agent => (
            <li key={agent.agent_id} data-my-agent-id={agent.agent_id}>
              <Avatar identity={agent} size={34} catalogLoaded={catalogLoaded} />
              <strong>{agent.name}</strong>
              {availableAgentIds.has(agent.agent_id) && (
                <Button size="sm" role="ghost" label={t('rendererNext.nav.openConversation', '打开助手')}
                  onClick={() => onOpenAssistant(agent.agent_id)} />
              )}
              <Button size="sm" label={t('common.edit', '编辑')}
                attrs={{ 'data-my-agent-edit': agent.agent_id }}
                onClick={() => setEditing(agent)} />
              <Button size="sm" label={t('agents.contribute', '贡献')}
                attrs={{ 'data-my-agent-contribute': agent.agent_id }}
                onClick={() => setContributing(agent)} />
            </li>
          ))}
        </ul>
      ) : <p className="state-row" data-my-agents-empty>{t('catalog.mine_empty_agents', '还没有创建智能体')}</p>)}
      {creating && <CreateAgentDialog t={t} onClose={() => setCreating(false)} onCreated={onRefreshAgents} />}
      {editing && <EditAgentDialog t={t} lang={lang} agent={editing}
        onClose={() => setEditing(null)} onSaved={onRefreshAgents} />}
      {contributing && <AgentContributionDialog t={t} agent={contributing}
        onClose={() => setContributing(null)} />}
    </div>
  );
}

function InstalledAgentsView({ t, agents, agentsState, catalogLoaded, onRefreshAgents }: {
  t: T;
  agents: AgentSummary[];
  agentsState: 'idle' | LoadState;
  catalogLoaded: boolean;
  onRefreshAgents: () => Promise<void>;
}) {
  const [busyId, setBusyId] = useState<string | null>(null);
  const [error, setError] = useState('');
  const [installedMeta, setInstalledMeta] = useState<MarketplaceInstalledMap>({});
  const [catalogRows, setCatalogRows] = useState<MarketplaceCatalogRow[]>([]);
  const [filter, setFilter] = useState<'all' | 'update' | 'off'>('all');
  const [search, setSearch] = useState('');
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  useEffect(() => {
    let cancelled = false;
    void Promise.all([
      readMarketplaceCatalog('agent').catch(() => ({ list: [] as MarketplaceCatalogRow[], total: 0 })),
      readInstalledMarketplaceState('agent').catch(() => ({} as MarketplaceInstalledMap)),
    ]).then(([catalogResult, meta]) => {
      if (cancelled) return;
      setCatalogRows(catalogResult.list);
      setInstalledMeta(meta);
    });
    return () => { cancelled = true; };
  }, []);
  const installed = useMemo(() => agents.filter(agent => agent.source === 'marketplace'), [agents]);
  const catalogById = useMemo(() => new Map(catalogRows.map(row => [row.id, row])), [catalogRows]);
  const updateSet = useMemo(() => new Set(installed.filter((agent) => {
    const row = catalogById.get(agent.agent_id) ?? { version: undefined, published_at: undefined, updated_at: undefined };
    return marketplaceUpdateAvailable(row, installedMeta[agent.agent_id]);
  }).map(agent => agent.agent_id)), [catalogById, installed, installedMeta]);
  const offCount = installed.filter(agent => agent.enabled === false).length;
  const updateCount = updateSet.size;
  const normalizedQuery = search.trim().toLowerCase();
  const visibleInstalled = installed.filter((agent) => {
    if (filter === 'update' && !updateSet.has(agent.agent_id)) return false;
    if (filter === 'off' && agent.enabled !== false) return false;
    return !normalizedQuery || agent.name.toLowerCase().includes(normalizedQuery);
  });
  const filterItems: Array<{ value: 'all' | 'update' | 'off'; label: string; attrs: Record<string, string> }> = [
    { value: 'all', label: t('catalog.installed_filter_all', '全部 {n}', { n: installed.length }), attrs: { 'data-installed-agents-filter': 'all' } },
    { value: 'update', label: t('catalog.installed_filter_update', '有更新 {n}', { n: updateCount }), attrs: { 'data-installed-agents-filter': 'update' } },
    { value: 'off', label: t('catalog.installed_filter_off', '已停用 {n}', { n: offCount }), attrs: { 'data-installed-agents-filter': 'off' } },
  ];

  async function toggle(agent: AgentSummary) {
    if (busyId) return;
    const next = agent.enabled === false;
    setBusyId(agent.agent_id);
    setError('');
    try {
      const enabled = await setMarketplaceContentEnabled('agent', agent.agent_id, next);
      if (enabled !== next) throw new Error(t('rendererNext.connections.toggleRejected', '宿主拒绝了这次启停。'));
      await onRefreshAgents();
    } catch (cause) {
      if (mounted.current) setError(errorText(cause));
    } finally {
      if (mounted.current) setBusyId(null);
    }
  }

  async function uninstall(agent: AgentSummary) {
    if (busyId) return;
    setBusyId(agent.agent_id);
    setError('');
    try {
      await uninstallMarketplaceContent('agent', agent.agent_id);
      await onRefreshAgents();
    } catch (cause) {
      if (mounted.current) setError(errorText(cause));
    } finally {
      if (mounted.current) setBusyId(null);
    }
  }

  return (
    <div data-installed-agents>
      {agentsState === 'loading' && <p className="state-row" role="status">{t('rendererNext.loadingAssistants', '正在读取助手目录…')}</p>}
      {agentsState === 'error' && <p className="state-row" role="alert">{t('rendererNext.assistantLoadFailed', '无法读取助手')}</p>}
      {agentsState === 'ready' && !installed.length && (
        <p className="state-row" data-installed-agents-empty>{t('catalog.installed_empty_agents', '还没有从平台安装的智能体')}</p>
      )}
      {agentsState === 'ready' && installed.length > 0 && (
        <>
          <p className="thread-subtitle" data-installed-agents-summary>
            {t('catalog.installed_summary_agents', '{n} 个从平台安装的智能体', { n: installed.length })}
            {offCount > 0 ? ` · ${t('catalog.installed_summary_off', '{n} 个已停用', { n: offCount })}` : ''}
            {updateCount > 0 ? ` · ${t('catalog.installed_summary_update', '{n} 个有更新', { n: updateCount })}` : ''}
          </p>
          <div className="connections-toolbar">
            <SharedField id="installed-agents-search" type="search" value={search} onChange={setSearch}
              ariaLabel={t('marketplace.search', '搜索')} placeholder={t('marketplace.search_ph', '搜索')}
              attrs={{ 'data-installed-agents-search': '' }} />
            <SharedSegments label={t('catalog.installed_filter_label', '按状态筛选')} value={filter}
              items={filterItems} onChange={setFilter} />
          </div>
          {visibleInstalled.length === 0 && (
            <div className="state-row" data-installed-agents-no-match>
              <span>{t('catalog.installed_no_match', '没有符合条件的内容')}</span>
              <Button size="sm" role="ghost" label={t('rendererNext.marketplace.clearFilters', '清除筛选')}
                attrs={{ 'data-installed-agents-clear': '' }}
                onClick={() => { setFilter('all'); setSearch(''); }} />
            </div>
          )}
          {visibleInstalled.length > 0 && <div className="skills-list">
          {visibleInstalled.map((agent) => {
            const enabled = agent.enabled !== false;
            return (
              <article key={agent.agent_id} className="skill-card" data-installed-agent-id={agent.agent_id}
                data-installed-agent-enabled={enabled ? 'true' : 'false'}
                data-installed-agent-update={updateSet.has(agent.agent_id) ? 'true' : 'false'}>
                <div className="skill-card-heading">
                  <Avatar identity={agent} size={34} catalogLoaded={catalogLoaded} />
                  <h4>{agent.name}</h4>
                </div>
                <p className="skill-card-description">
                  {enabled ? t('rendererNext.connections.enabled', '已启用') : t('rendererNext.connections.disabled', '已停用')}
                </p>
                <div className="connection-card-actions">
                  <Button size="sm" label={enabled ? t('rendererNext.connections.disable', '停用') : t('rendererNext.connections.enable', '启用')}
                    disabled={busyId !== null} attrs={{ 'data-installed-agent-toggle': agent.agent_id }}
                    onClick={() => { void toggle(agent); }} />
                  <Button size="sm" role="danger" className="connection-action-danger" label={t('marketplace.uninstall', '卸载')}
                    disabled={busyId !== null} attrs={{ 'data-installed-agent-uninstall': agent.agent_id }}
                    onClick={() => { void uninstall(agent); }} />
                </div>
              </article>
            );
          })}
        </div>}
        </>
      )}
      {error && <p className="marketplace-operation-error" role="alert" data-installed-agents-error>{error}</p>}
    </div>
  );
}

type SkillOriginFilter = 'all' | 'custom' | 'local';

function MySkillsView({ t, lang, accountGeneration }: {
  t: T;
  lang: string;
  accountGeneration: { current: number };
}) {
  const [state, setState] = useState<LoadState>('loading');
  const [error, setError] = useState('');
  const [skills, setSkills] = useState<Skill[]>([]);
  const [openSkills, setOpenSkills] = useState<OpenSkill[]>([]);
  const [rootsEnabled, setRootsEnabled] = useState<boolean | null>(null);
  const [rootsBusy, setRootsBusy] = useState(false);
  const [rootsError, setRootsError] = useState('');
  const [origin, setOrigin] = useState<SkillOriginFilter>('all');
  const [search, setSearch] = useState('');
  const [creating, setCreating] = useState(false);
  const [editing, setEditing] = useState<Skill | null>(null);
  const [contributing, setContributing] = useState<Skill | null>(null);
  const [filesSkill, setFilesSkill] = useState<Skill | null>(null);
  const [versionsSkill, setVersionsSkill] = useState<Skill | null>(null);
  const [showContributions, setShowContributions] = useState(false);
  const [removeTarget, setRemoveTarget] = useState<{ packageName: string; skillName: string } | null>(null);
  const [removeBusy, setRemoveBusy] = useState(false);
  const [removeError, setRemoveError] = useState('');
  const [reloadToken, setReloadToken] = useState(0);
  const mounted = useRef(true);
  const request = useRef(0);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; request.current += 1; }; }, []);

  useEffect(() => {
    const seq = ++request.current;
    const generation = accountGeneration.current;
    const current = () => mounted.current && seq === request.current && generation === accountGeneration.current;
    setState('loading');
    setError('');
    void (async () => {
      try {
        const [all, open, roots] = await Promise.all([
          listSkills(), listOpenSkills(), getGlobalSkillRootsEnabled(),
        ]);
        if (!current()) return;
        setSkills(all);
        setOpenSkills(open);
        setRootsEnabled(roots);
        setState('ready');
      } catch (cause) {
        if (!current()) return;
        setError(errorText(cause));
        setState('error');
      }
    })();
  }, [accountGeneration, reloadToken]);

  const custom = skills.filter(skill =>
    skill.source === 'custom' && skill.category !== 'external' && skill.category !== 'workspace');
  const customItems = custom.map(skill => ({
    key: `custom:${skill.id}`, id: skill.id, name: skill.name,
    description: lang === 'zh' ? skill.description_zh || skill.description_en || '' : skill.description_en || skill.description_zh || '',
    origin: 'custom' as const, enabled: skill.enabled, packageName: '',
  }));
  const localItems = openSkills.map(skill => ({
    key: `local:${skill.id}`, id: skill.id, name: skill.name,
    description: skill.description || '', origin: 'local' as const, enabled: skill.enabled !== false,
    packageName: skill.package_name || '',
  }));
  const items = origin === 'custom' ? customItems : origin === 'local' ? localItems : [...customItems, ...localItems];
  const normalizedQuery = search.trim().toLowerCase();
  const visibleItems = items.filter(item =>
    !normalizedQuery || `${item.name} ${item.description}`.toLowerCase().includes(normalizedQuery));

  async function changeRoots(next: boolean) {
    if (rootsBusy) return;
    setRootsBusy(true);
    setRootsError('');
    try {
      const enabled = await setGlobalSkillRootsEnabled(next);
      if (enabled !== next) throw new Error(t('rendererNext.connections.toggleRejected', '宿主拒绝了这次启停。'));
      setReloadToken(value => value + 1);
    } catch (cause) {
      setRootsError(errorText(cause));
    } finally {
      setRootsBusy(false);
    }
  }

  async function confirmRemovePackage() {
    if (!removeTarget || removeBusy) return;
    setRemoveBusy(true);
    setRemoveError('');
    try {
      const result = await removeSkillPackage(removeTarget.packageName);
      if (result.ok === false) throw new Error(result.error || t('settings.packages.action_failed', '操作未能完成。'));
      setRemoveTarget(null);
      setReloadToken(value => value + 1);
    } catch (cause) {
      setRemoveError(errorText(cause));
    } finally {
      setRemoveBusy(false);
    }
  }

  const originItems: Array<{ value: SkillOriginFilter; label: string; attrs: Record<string, string> }> = [
    { value: 'all', label: `${t('marketplace.all', '全部')} · ${customItems.length + localItems.length}`, attrs: { 'data-my-skills-origin': 'all' } },
    { value: 'custom', label: `${t('catalog.origin_custom', '自定义')} · ${customItems.length}`, attrs: { 'data-my-skills-origin': 'custom' } },
    { value: 'local', label: `${t('catalog.origin_local', '本机已有')} · ${localItems.length}`, attrs: { 'data-my-skills-origin': 'local' } },
  ];

  return (
    <section className="skills-catalog" data-my-skills aria-labelledby="my-skills-title">
      <header className="plugin-header">
        <h2 id="my-skills-title">{t('catalog.mine_skills_title', '我的技能')}</h2>
        <div className="plugin-header-actions">
          <Button size="sm" label={t('skills.contribute_mine', '我的贡献')}
            attrs={{ 'data-my-skills-contributions': '' }} onClick={() => setShowContributions(true)} />
          <Button size="sm" role="primary" label={t('skill_modal.title_create', '新建技能')}
            attrs={{ 'data-my-skills-create': '' }} onClick={() => setCreating(true)} />
          <Button iconOnly icon="refresh" label={t('rendererNext.refreshSkills', '刷新技能目录')}
            attrs={{ 'data-my-skills-refresh': '' }}
            disabled={state === 'loading'} onClick={() => setReloadToken(value => value + 1)} />
        </div>
      </header>
      <div className="my-skills-roots">
        <label className="my-skills-roots-toggle">
          <Checkbox id="my-skills-global-roots" label={t('catalog.global_roots_label', '读取全局技能文件夹')}
            value={rootsEnabled === true} disabled={rootsBusy || rootsEnabled === null}
            attrs={{ 'data-skills-global-roots': '' }}
            onChange={(next) => { void changeRoots(next); }} />
          <span>{t('catalog.global_roots_label', '读取全局技能文件夹')}</span>
        </label>
        <p>{t('catalog.local_bar_text', '本机已有的技能来自你装的外部代码包和本机共享的技能文件夹（如 ~/.claude、~/.codex），这里只读取，不会改动文件。')}</p>
        {rootsError && <p className="marketplace-operation-error" role="alert" data-my-skills-roots-error>{rootsError}</p>}
      </div>
      {state === 'loading' && <div className="state-row" role="status" data-my-skills-status="loading">
        <Icon name="loader" />{t('rendererNext.connections.skillsLoading', '正在读取技能目录…')}
      </div>}
      {state === 'error' && (
        <div className="state-card plugin-error" role="alert" data-my-skills-status="error">
          <Icon name="x-circle" />
          <div><strong>{t('rendererNext.connections.skillsFailed', '读取技能目录失败')}</strong><p>{error}</p></div>
          <Button size="sm" label={t('rendererNext.retry', '重试')} onClick={() => setReloadToken(value => value + 1)} />
        </div>
      )}
      {state === 'ready' && (
        <>
          <div className="connections-toolbar">
            <SharedField id="my-skills-search" type="search" value={search} onChange={setSearch}
              ariaLabel={t('marketplace.search', '搜索')} placeholder={t('marketplace.search_ph', '搜索')}
              attrs={{ 'data-my-skills-search': '' }} />
            <SharedSegments label={t('catalog.origin_filter_label', '按来源筛选')} value={origin}
              items={originItems} onChange={setOrigin} />
          </div>
          {items.length === 0 && <p className="state-row" data-my-skills-empty>
            {origin === 'all' ? t('catalog.mine_empty_skills', '这里还是空的')
              : t('catalog.installed_no_match', '没有符合条件的内容')}
          </p>}
          {items.length > 0 && visibleItems.length === 0 && (
            <div className="state-row" data-my-skills-no-match>
              <span>{t('catalog.installed_no_match', '没有符合条件的内容')}</span>
              <Button size="sm" role="ghost" label={t('rendererNext.marketplace.clearFilters', '清除筛选')}
                attrs={{ 'data-my-skills-clear': '' }} onClick={() => { setOrigin('all'); setSearch(''); }} />
            </div>
          )}
          {visibleItems.length > 0 && (
            <div className="skills-list" data-my-skills-list>
              {visibleItems.map(item => (
                <article key={item.key} className="skill-card" data-my-skill-id={item.id} data-my-skill-origin={item.origin}>
                  <div className="skill-card-heading">
                    <span className="skill-card-icon"><Icon name="book-open" /></span>
                    <h4>{item.name}</h4>
                  </div>
                  <p className="skill-card-description">{item.description || t('catalog.no_desc', '暂无说明')}</p>
                  <div className="skill-card-metadata">
                    <span className="skill-card-status">
                      {item.origin === 'custom' ? t('catalog.origin_custom', '自定义') : t('catalog.origin_local', '本机已有')}
                    </span>
                    <span>{item.enabled ? t('rendererNext.connections.enabled', '已启用') : t('rendererNext.connections.disabled', '已停用')}</span>
                  </div>
                  <div className="connection-card-actions my-skill-actions">
                    {item.origin === 'custom' && (
                      <>
                        <Button size="sm" label={t('skills.files_edit', '编辑文件')}
                          attrs={{ 'data-my-skill-files': item.id }}
                          onClick={() => {
                            const target = skills.find(skill => skill.id === item.id);
                            if (target) setFilesSkill(target);
                          }} />
                        <Button size="sm" label={t('common.edit', '编辑')}
                          attrs={{ 'data-my-skill-edit': item.id }}
                          onClick={() => {
                            const target = skills.find(skill => skill.id === item.id);
                            if (target) setEditing(target);
                          }} />
                        <Button size="sm" label={t('skills.contribute', '贡献')}
                          attrs={{ 'data-my-skill-contribute': item.id }}
                          onClick={() => {
                            const target = skills.find(skill => skill.id === item.id);
                            if (target) setContributing(target);
                          }} />
                        <Button size="sm" label={t('skills.versions_edit', '版本')}
                          attrs={{ 'data-my-skill-versions': item.id }}
                          onClick={() => {
                            const target = skills.find(skill => skill.id === item.id);
                            if (target) setVersionsSkill(target);
                          }} />
                      </>
                    )}
                    {item.origin === 'local' && item.packageName && (
                      <Button size="sm" role="danger" className="connection-action-danger"
                        label={t('settings.packages.remove', '移除')}
                        attrs={{ 'data-my-skill-package-remove': item.packageName }}
                        onClick={() => {
                          setRemoveError('');
                          setRemoveTarget({ packageName: item.packageName, skillName: item.name });
                        }} />
                    )}
                  </div>
                </article>
              ))}
            </div>
          )}
        </>
      )}
      {creating && <CreateSkillDialog t={t} onClose={() => setCreating(false)}
        onCreated={() => setReloadToken(value => value + 1)} />}
      {editing && <EditSkillDialog t={t} lang={lang} skill={editing}
        onClose={() => setEditing(null)}
        onSaved={() => setReloadToken(value => value + 1)} />}
      {contributing && <SkillContributionDialog t={t} skill={contributing}
        onClose={() => setContributing(null)} />}
      {filesSkill && <SkillFilesDialog t={t} skill={filesSkill}
        onClose={() => setFilesSkill(null)}
        onSaved={() => setReloadToken(value => value + 1)} />}
      {versionsSkill && <SkillVersionsDialog t={t} skill={versionsSkill}
        onClose={() => setVersionsSkill(null)}
        onRollback={() => setReloadToken(value => value + 1)} />}
      {showContributions && <MyContributionsDialog t={t}
        onClose={() => setShowContributions(false)} />}
      {removeTarget && (
        <ContactsDialog title={t('settings.packages.remove_title', '移除 {name}？', { name: removeTarget.packageName })}
          description={t('settings.packages.remove_msg', '将删除该包及其文件；它提供的技能和命令会立即不可用。')}
          onClose={() => { if (!removeBusy) setRemoveTarget(null); }}
          initialFocus="[data-package-remove-cancel]"
          footer={<>
            <Button label={t('common.cancel', '取消')} role="secondary" disabled={removeBusy}
              attrs={{ 'data-package-remove-cancel': '' }}
              onClick={() => { if (!removeBusy) { setRemoveTarget(null); setRemoveError(''); } }} />
            <Button label={t('settings.packages.remove', '移除')} role="danger" loading={removeBusy} disabled={removeBusy}
              attrs={{ 'data-package-remove-confirm': '' }}
              onClick={() => { void confirmRemovePackage(); }} />
          </>}>
          <div data-package-remove-dialog>
            <p>{t('rendererNext.connections.toggleTarget', '目标：{name}', { name: removeTarget.skillName })}</p>
            {removeError && <p className="marketplace-operation-error" role="alert" data-package-remove-error>{removeError}</p>}
          </div>
        </ContactsDialog>
      )}
    </section>
  );
}

function InstalledSkillsView({ t, lang, accountGeneration, onContentChanged }: {
  t: T;
  lang: string;
  accountGeneration: { current: number };
  onContentChanged: () => void;
}) {
  const [state, setState] = useState<LoadState>('loading');
  const [error, setError] = useState('');
  const [rows, setRows] = useState<Skill[]>([]);
  const [catalog, setCatalog] = useState<MarketplaceCatalogRow[]>([]);
  const [filter, setFilter] = useState<'all' | 'update' | 'off'>('all');
  const [search, setSearch] = useState('');
  const [skillOwners, setSkillOwners] = useState<AgentSkillOwner[]>([]);
  const [confirmDisable, setConfirmDisable] = useState<Skill | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [actionError, setActionError] = useState('');
  const [reloadToken, setReloadToken] = useState(0);
  const mounted = useRef(true);
  const request = useRef(0);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; request.current += 1; }; }, []);
  useEffect(() => {
    let cancelled = false;
    const generation = accountGeneration.current;
    void listAgentSkillOwners().then((owners) => {
      if (!cancelled && generation === accountGeneration.current) setSkillOwners(owners);
    }).catch(() => { /* direct toggles still work without dependency lookup */ });
    return () => { cancelled = true; };
  }, [accountGeneration]);

  useEffect(() => {
    const seq = ++request.current;
    const generation = accountGeneration.current;
    const current = () => mounted.current && seq === request.current && generation === accountGeneration.current;
    setState('loading');
    setError('');
    void Promise.all([
      listSkills(),
      readMarketplaceCatalog('skill').catch(() => ({ list: [] as MarketplaceCatalogRow[], total: 0 })),
    ]).then(([skills, catalogResult]) => {
      if (!current()) return;
      setRows(skills.filter(skill => skill.source === 'marketplace'));
      setCatalog(catalogResult.list);
      setState('ready');
    }).catch((cause) => {
      if (!current()) return;
      setError(errorText(cause));
      setState('error');
    });
  }, [accountGeneration, reloadToken]);

  async function toggle(skill: Skill): Promise<boolean> {
    if (busyId) return false;
    const next = !skill.enabled;
    setBusyId(skill.id);
    setActionError('');
    try {
      const result = await setSkillEnabled(skill.id, next);
      if (!result.ok || result.enabled !== next) {
        throw new Error(t('rendererNext.connections.toggleRejected', '宿主拒绝了这次启停。'));
      }
      setReloadToken(value => value + 1);
      onContentChanged();
      return true;
    } catch (cause) {
      if (mounted.current) setActionError(errorText(cause));
      return false;
    } finally {
      if (mounted.current) setBusyId(null);
    }
  }

  async function uninstall(skill: Skill) {
    if (busyId) return;
    setBusyId(skill.id);
    setActionError('');
    try {
      await uninstallMarketplaceContent('skill', skill.id);
      setReloadToken(value => value + 1);
      onContentChanged();
    } catch (cause) {
      if (mounted.current) setActionError(errorText(cause));
    } finally {
      if (mounted.current) setBusyId(null);
    }
  }

  const catalogById = useMemo(() => new Map(catalog.map(row => [row.id, row])), [catalog]);
  const updateSet = useMemo(() => new Set(rows.filter((skill) => {
    const row = catalogById.get(skill.id) ?? { version: undefined, published_at: undefined, updated_at: undefined };
    return marketplaceUpdateAvailable(row, {
      enabled: skill.enabled, version: skill.version,
      publishedAt: skill.marketplace_published_at, updatedAt: skill.marketplace_updated_at,
    });
  }).map(skill => skill.id)), [catalogById, rows]);
  const offCount = rows.filter(skill => !skill.enabled).length;
  const updateCount = updateSet.size;
  const normalizedQuery = search.trim().toLowerCase();
  const visibleRows = rows.filter((skill) => {
    if (filter === 'update' && !updateSet.has(skill.id)) return false;
    if (filter === 'off' && skill.enabled) return false;
    if (!normalizedQuery) return true;
    const description = lang === 'zh' ? skill.description_zh || skill.description_en || '' : skill.description_en || skill.description_zh || '';
    return `${skill.name} ${description}`.toLowerCase().includes(normalizedQuery);
  });
  const filterItems: Array<{ value: 'all' | 'update' | 'off'; label: string; attrs: Record<string, string> }> = [
    { value: 'all', label: t('catalog.installed_filter_all', '全部 {n}', { n: rows.length }), attrs: { 'data-installed-skills-filter': 'all' } },
    { value: 'update', label: t('catalog.installed_filter_update', '有更新 {n}', { n: updateCount }), attrs: { 'data-installed-skills-filter': 'update' } },
    { value: 'off', label: t('catalog.installed_filter_off', '已停用 {n}', { n: offCount }), attrs: { 'data-installed-skills-filter': 'off' } },
  ];

  return (
    <section className="skills-catalog" data-installed-skills aria-labelledby="installed-skills-title">
      <header className="plugin-header">
        <h2 id="installed-skills-title">{t('catalog.installed_skills_title', '已安装的技能')}</h2>
        <Button iconOnly icon="refresh" label={t('rendererNext.refreshSkills', '刷新技能目录')}
          attrs={{ 'data-installed-skills-refresh': '' }}
          disabled={state === 'loading'} onClick={() => setReloadToken(value => value + 1)} />
      </header>
      {state === 'loading' && <div className="state-row" role="status">
        <Icon name="loader" />{t('rendererNext.connections.skillsLoading', '正在读取技能目录…')}
      </div>}
      {state === 'error' && (
        <div className="state-card plugin-error" role="alert">
          <Icon name="x-circle" />
          <div><strong>{t('rendererNext.connections.skillsFailed', '读取技能目录失败')}</strong><p>{error}</p></div>
          <Button size="sm" label={t('rendererNext.retry', '重试')} onClick={() => setReloadToken(value => value + 1)} />
        </div>
      )}
      {state === 'ready' && !rows.length && <p className="state-row" data-installed-skills-empty>
        {t('catalog.installed_empty_skills', '还没有从平台安装的技能')}
      </p>}
      {state === 'ready' && rows.length > 0 && (
        <>
          <p className="thread-subtitle" data-installed-skills-summary>
            {t('catalog.installed_summary_skills', '{n} 个从平台安装的技能', { n: rows.length })}
            {offCount > 0 ? ` · ${t('catalog.installed_summary_off', '{n} 个已停用', { n: offCount })}` : ''}
            {updateCount > 0 ? ` · ${t('catalog.installed_summary_update', '{n} 个有更新', { n: updateCount })}` : ''}
          </p>
          <div className="connections-toolbar">
            <SharedField id="installed-skills-search" type="search" value={search} onChange={setSearch}
              ariaLabel={t('marketplace.search', '搜索')} placeholder={t('marketplace.search_ph', '搜索')}
              attrs={{ 'data-installed-skills-search': '' }} />
            <SharedSegments label={t('catalog.installed_filter_label', '按状态筛选')} value={filter}
              items={filterItems} onChange={setFilter} />
          </div>
          {visibleRows.length === 0 && (
            <div className="state-row" data-installed-skills-no-match>
              <span>{t('catalog.installed_no_match', '没有符合条件的内容')}</span>
              <Button size="sm" role="ghost" label={t('rendererNext.marketplace.clearFilters', '清除筛选')}
                attrs={{ 'data-installed-skills-clear': '' }}
                onClick={() => { setFilter('all'); setSearch(''); }} />
            </div>
          )}
          {visibleRows.length > 0 && <div className="skills-list">
          {visibleRows.map(skill => {
            const description = lang === 'zh' ? skill.description_zh || skill.description_en : skill.description_en;
            return (
              <article key={skill.id} className="skill-card" data-installed-skill-id={skill.id}
                data-installed-skill-enabled={skill.enabled ? 'true' : 'false'}
                data-installed-skill-update={updateSet.has(skill.id) ? 'true' : 'false'}>
                <div className="skill-card-heading">
                  <span className="skill-card-icon"><Icon name="book-open" /></span>
                  <h4>{skill.name}</h4>
                </div>
                {description && <p className="skill-card-description">{description}</p>}
                <div className="skill-card-footer">
                  <div className="skill-card-metadata">
                    <span className="skill-card-status" data-skill-enabled data-enabled={skill.enabled}>
                      {skillEnabledLabel(skill, t)}
                    </span>
                    <span>{skillOrigin(skill, t)}{skill.version ? ` · v${skill.version}` : ''}</span>
                  </div>
                  <div className="connection-card-actions">
                    <Button size="sm" label={skill.enabled ? t('rendererNext.connections.disable', '停用') : t('rendererNext.connections.enable', '启用')}
                      disabled={busyId !== null} attrs={{ 'data-installed-skill-toggle': skill.id }}
                      onClick={() => {
                        if (skill.enabled && dependentAgentNames(skill, skillOwners).length > 0) {
                          setActionError('');
                          setConfirmDisable(skill);
                          return;
                        }
                        void toggle(skill);
                      }} />
                    <Button size="sm" role="danger" className="connection-action-danger" label={t('marketplace.uninstall', '卸载')}
                      disabled={busyId !== null} attrs={{ 'data-installed-skill-uninstall': skill.id }}
                      onClick={() => { void uninstall(skill); }} />
                  </div>
                </div>
              </article>
            );
          })}
        </div>}
        </>
      )}
      {confirmDisable && (
        <ToggleConfirm t={t} kind="skill" name={confirmDisable.name} next={false}
          busy={busyId === confirmDisable.id} error={actionError}
          dependents={dependentAgentNames(confirmDisable, skillOwners)}
          onCancel={() => { if (!busyId) { setConfirmDisable(null); setActionError(''); } }}
          onConfirm={() => {
            void toggle(confirmDisable).then((ok) => { if (ok) setConfirmDisable(null); });
          }} />
      )}
      {actionError && <p className="marketplace-operation-error" role="alert" data-installed-skills-error>{actionError}</p>}
    </section>
  );
}

function skillEnabledLabel(skill: Skill, t: T): string {
  return skill.enabled
    ? t('rendererNext.connections.enabled', '已启用')
    : t('rendererNext.connections.disabled', '已停用');
}

function skillSecurityLabel(skill: Skill, t: T): string {
  const verdict = skill.security?.verdict?.key;
  if (verdict === 'blocked') {
    return t(skill.security?.verdictSource === 'deep'
      ? 'settings.security.decision_blocked_deep' : 'settings.security.decision_blocked_local', '已拦截');
  }
  if (verdict) return t(`settings.security.decision_${verdict}`, verdict);
  if (skill.security?.status) return t(`rendererNext.connections.security.${skill.security.status}`, skill.security.status);
  if (skill.status) return skill.status;
  return '';
}

function CreateAgentDialog({ t, onClose, onCreated }: {
  t: T;
  onClose: () => void;
  onCreated: () => Promise<void>;
}) {
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    const trimmed = name.trim();
    if (!trimmed) {
      setError(t('agents.input_name_needed', '请输入名称'));
      return;
    }
    setBusy(true);
    setError('');
    try {
      await createCustomAgent({ name: trimmed, description: description.trim() });
      await onCreated();
      onClose();
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setBusy(false);
    }
  }

  return (
    <ContactsDialog title={t('agent_modal.title', '新建智能体')}
      onClose={() => { if (!busy) onClose(); }} closeLabel={t('marketplace.close', '关闭')}
      initialFocus="#my-agent-create-name"
      footer={<>
        <Button label={t('auto.create_btn', '创建')} role="primary" submitForm="my-agent-create-form"
          loading={busy} disabled={busy} attrs={{ 'data-my-agent-create-submit': '' }} />
        <Button label={t('marketplace.close', '关闭')} role="secondary" disabled={busy}
          attrs={{ 'data-my-agent-create-cancel': '' }} onClick={() => { if (!busy) onClose(); }} />
      </>}>
      <form id="my-agent-create-form" className="connections-create-form" onSubmit={submit}>
        <label htmlFor="my-agent-create-name">{t('agent_modal.name', '名称')}</label>
        <Field id="my-agent-create-name" value={name} onChange={setName}
          ariaLabel={t('agent_modal.name', '名称')}
          placeholder={t('agent_modal.name_placeholder', '例如：代码审查助手')}
          attrs={{ 'data-my-agent-create-name': '' }} />
        <label htmlFor="my-agent-create-description">{t('agent_modal.desc', '简介')}</label>
        <Field kind="textarea" id="my-agent-create-description" value={description} onChange={setDescription}
          ariaLabel={t('agent_modal.desc', '简介')}
          placeholder={t('agent_modal.desc_placeholder', '例如：帮我在提交前审查代码，重点看逻辑漏洞和安全问题...')}
          attrs={{ 'data-my-agent-create-description': '', rows: 3 }} />
        {error && <p className="marketplace-operation-error" role="alert" data-my-agent-create-error>{error}</p>}
      </form>
    </ContactsDialog>
  );
}

function EditAgentDialog({ t, lang, agent, onClose, onSaved }: {
  t: T;
  lang: string;
  agent: AgentSummary;
  onClose: () => void;
  onSaved: () => Promise<void>;
}) {
  const [name, setName] = useState(agent.name);
  const [description, setDescription] = useState('');
  const [initial, setInitial] = useState<{ name: string; description: string } | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError('');
    void getAgentDetail(agent.agent_id).then((detail) => {
      if (cancelled) return;
      const currentDescription = lang === 'zh'
        ? detail.description_zh || detail.description_en || ''
        : detail.description_en || detail.description_zh || '';
      setInitial({ name: detail.name, description: currentDescription });
      setName(detail.name);
      setDescription(currentDescription);
      setLoading(false);
    }).catch((cause) => {
      if (cancelled) return;
      setError(errorText(cause));
      setLoading(false);
    });
    return () => { cancelled = true; };
  }, [agent.agent_id, lang]);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy || !initial) return;
    const trimmed = name.trim();
    if (!trimmed) {
      setError(t('agents.input_name_needed', '请输入名称'));
      return;
    }
    const updates: { name?: string; description?: string } = {};
    if (trimmed !== initial.name) updates.name = trimmed;
    if (description.trim() !== initial.description.trim()) updates.description = description.trim();
    if (!Object.keys(updates).length) {
      onClose();
      return;
    }
    setBusy(true);
    setError('');
    try {
      await updateCustomAgent(agent.agent_id, updates);
      await onSaved();
      onClose();
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setBusy(false);
    }
  }

  return (
    <ContactsDialog title={t('agent_modal.title_edit', '编辑智能体')}
      onClose={() => { if (!busy) onClose(); }} closeLabel={t('marketplace.close', '关闭')}
      initialFocus="#my-agent-edit-name"
      footer={<>
        <Button label={t('common.save', '保存')} role="primary" submitForm="my-agent-edit-form"
          loading={busy} disabled={busy || loading || !initial}
          attrs={{ 'data-my-agent-edit-submit': '' }} />
        <Button label={t('marketplace.close', '关闭')} role="secondary" disabled={busy}
          attrs={{ 'data-my-agent-edit-cancel': '' }} onClick={() => { if (!busy) onClose(); }} />
      </>}>
      <form id="my-agent-edit-form" className="connections-create-form" onSubmit={submit}>
        {loading && <p role="status" data-my-agent-edit-loading>{t('common.loading', '加载中…')}</p>}
        <label htmlFor="my-agent-edit-name">{t('agent_modal.name', '名称')}</label>
        <Field id="my-agent-edit-name" value={name} onChange={setName} disabled={loading || busy}
          ariaLabel={t('agent_modal.name', '名称')}
          placeholder={t('agent_modal.name_placeholder', '例如：代码审查助手')}
          attrs={{ 'data-my-agent-edit-name': '' }} />
        <label htmlFor="my-agent-edit-description">{t('agent_modal.desc', '简介')}</label>
        <Field kind="textarea" id="my-agent-edit-description" value={description} onChange={setDescription}
          disabled={loading || busy} ariaLabel={t('agent_modal.desc', '简介')}
          placeholder={t('agent_modal.desc_placeholder', '例如：帮我在提交前审查代码，重点看逻辑漏洞和安全问题...')}
          attrs={{ 'data-my-agent-edit-description': '', rows: 3 }} />
        {error && <p className="marketplace-operation-error" role="alert" data-my-agent-edit-error>{error}</p>}
      </form>
    </ContactsDialog>
  );
}

function EditSkillDialog({ t, lang, skill, onClose, onSaved }: {
  t: T;
  lang: string;
  skill: Skill;
  onClose: () => void;
  onSaved: () => void;
}) {
  const initialDescription = lang === 'zh'
    ? skill.description_zh || skill.description_en || ''
    : skill.description_en || skill.description_zh || '';
  const [name, setName] = useState(skill.name);
  const [description, setDescription] = useState(initialDescription);
  const [category, setCategory] = useState(skill.category || '');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    const trimmed = name.trim();
    if (!trimmed) {
      setError(t('skills.input_name_needed', '请输入名称'));
      return;
    }
    const updates: { name?: string; description?: string; category?: string } = {};
    if (trimmed !== skill.name) updates.name = trimmed;
    if (description.trim() !== initialDescription.trim()) updates.description = description.trim();
    if (category.trim() !== (skill.category || '').trim()) updates.category = category.trim();
    if (!Object.keys(updates).length) {
      onClose();
      return;
    }
    setBusy(true);
    setError('');
    try {
      await updateCustomSkill(skill.id, updates);
      onSaved();
      onClose();
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setBusy(false);
    }
  }

  return (
    <ContactsDialog title={t('skill_modal.title_edit', '编辑技能')}
      onClose={() => { if (!busy) onClose(); }} closeLabel={t('marketplace.close', '关闭')}
      initialFocus="#my-skill-edit-name"
      footer={<>
        <Button label={t('common.save', '保存')} role="primary" submitForm="my-skill-edit-form"
          loading={busy} disabled={busy} attrs={{ 'data-my-skill-edit-submit': '' }} />
        <Button label={t('marketplace.close', '关闭')} role="secondary" disabled={busy}
          attrs={{ 'data-my-skill-edit-cancel': '' }} onClick={() => { if (!busy) onClose(); }} />
      </>}>
      <form id="my-skill-edit-form" className="connections-create-form" onSubmit={submit}>
        <label htmlFor="my-skill-edit-name">{t('skill_modal.name', '名称（英文）')}</label>
        <Field id="my-skill-edit-name" value={name} onChange={setName}
          ariaLabel={t('skill_modal.name', '名称（英文）')}
          attrs={{ 'data-my-skill-edit-name': '' }} />
        <label htmlFor="my-skill-edit-description">{t('skill_modal.description', '简介')}</label>
        <Field kind="textarea" id="my-skill-edit-description" value={description} onChange={setDescription}
          ariaLabel={t('skill_modal.description', '简介')}
          placeholder={t('skill_modal.desc_placeholder', '一句话说明这个技能做什么、什么时候用...')}
          attrs={{ 'data-my-skill-edit-description': '', rows: 3 }} />
        <label htmlFor="my-skill-edit-category">{t('skill_modal.category', '分类')}</label>
        <Field id="my-skill-edit-category" value={category} onChange={setCategory}
          ariaLabel={t('skill_modal.category', '分类')}
          attrs={{ 'data-my-skill-edit-category': '' }} />
        {error && <p className="marketplace-operation-error" role="alert" data-my-skill-edit-error>{error}</p>}
      </form>
    </ContactsDialog>
  );
}

type SkillCreateMode = 'manual' | 'url' | 'dir';

function CreateSkillDialog({ t, onClose, onCreated }: {
  t: T;
  onClose: () => void;
  onCreated: () => void;
}) {
  const [mode, setMode] = useState<SkillCreateMode>('manual');
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [category, setCategory] = useState('');
  const [url, setUrl] = useState('');
  const [srcDir, setSrcDir] = useState('');
  const [busy, setBusy] = useState(false);
  const [picking, setPicking] = useState(false);
  const [error, setError] = useState('');

  async function pickDirectory() {
    if (busy || picking) return;
    setPicking(true);
    setError('');
    try {
      const picked = await pickSkillImportDir();
      if (!picked.cancelled && picked.path) setSrcDir(picked.path);
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setPicking(false);
    }
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    const trimmed = name.trim();
    if (mode === 'manual' && !trimmed) {
      setError(t('skills.input_name_needed', '请输入名称'));
      return;
    }
    if (mode === 'url' && !url.trim()) {
      setError(t('skill_modal.err_url_invalid', 'URL 必须以 http(s):// 开头'));
      return;
    }
    if (mode === 'dir' && !srcDir) {
      setError(t('skill_modal.err_dir_missing', '请先选择源目录'));
      return;
    }
    setBusy(true);
    setError('');
    try {
      if (mode === 'manual') {
        await createCustomSkill({
          name: trimmed,
          description: description.trim(),
          ...(category.trim() ? { category: category.trim() } : {}),
        });
      } else if (mode === 'url') {
        await createSkillFromUrl({
          ...(trimmed ? { name: trimmed } : {}),
          description: description.trim(),
          url: url.trim(),
        });
      } else {
        await createSkillFromDir({
          ...(trimmed ? { name: trimmed } : {}),
          description: description.trim(),
          srcDir,
        });
      }
      onCreated();
      onClose();
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setBusy(false);
    }
  }

  const modeItems: Array<{ value: SkillCreateMode; label: string; attrs: Record<string, string> }> = [
    { value: 'manual', label: t('skill_modal.tab_manual', '手动'), attrs: { 'data-my-skill-create-mode': 'manual' } },
    { value: 'url', label: t('skill_modal.tab_url', '从 URL 导入'), attrs: { 'data-my-skill-create-mode': 'url' } },
    { value: 'dir', label: t('skill_modal.tab_dir', '从文件夹导入'), attrs: { 'data-my-skill-create-mode': 'dir' } },
  ];

  return (
    <ContactsDialog title={t('skill_modal.title_create', '新建技能')}
      onClose={() => { if (!busy) onClose(); }} closeLabel={t('marketplace.close', '关闭')}
      initialFocus="#my-skill-create-name"
      footer={<>
        <Button label={t('auto.create_btn', '创建')} role="primary" submitForm="my-skill-create-form"
          loading={busy} disabled={busy || picking} attrs={{ 'data-my-skill-create-submit': '' }} />
        <Button label={t('marketplace.close', '关闭')} role="secondary" disabled={busy || picking}
          attrs={{ 'data-my-skill-create-cancel': '' }} onClick={() => { if (!busy) onClose(); }} />
      </>}>
      <form id="my-skill-create-form" className="connections-create-form" onSubmit={submit}>
        <SharedSegments label={t('skill_modal.title_create', '新建技能')} value={mode}
          items={modeItems} onChange={(next) => { setMode(next); setError(''); }} />
        <label htmlFor="my-skill-create-name">{t('skill_modal.name', '名称（英文）')}</label>
        <Field id="my-skill-create-name" value={name} onChange={setName}
          ariaLabel={t('skill_modal.name', '名称（英文）')}
          placeholder={t('skill_modal.name_placeholder', '例如：web-summary')}
          attrs={{ 'data-my-skill-create-name': '' }} />
        <label htmlFor="my-skill-create-description">{t('skill_modal.description', '简介')}</label>
        <Field kind="textarea" id="my-skill-create-description" value={description} onChange={setDescription}
          ariaLabel={t('skill_modal.description', '简介')}
          placeholder={t('skill_modal.desc_placeholder', '一句话说明这个技能做什么、什么时候用...')}
          attrs={{ 'data-my-skill-create-description': '', rows: 3 }} />
        {mode === 'manual' && <>
          <label htmlFor="my-skill-create-category">{t('skill_modal.category', '分类')}</label>
          <Field id="my-skill-create-category" value={category} onChange={setCategory}
            ariaLabel={t('skill_modal.category', '分类')}
            attrs={{ 'data-my-skill-create-category': '' }} />
        </>}
        {mode === 'url' && <>
          <label htmlFor="my-skill-create-url">{t('skill_modal.url', 'URL')}</label>
          <Field id="my-skill-create-url" type="url" value={url} onChange={setUrl}
            ariaLabel={t('skill_modal.url', 'URL')} placeholder={t('skill_modal.url_placeholder', 'https://...')}
            attrs={{ 'data-my-skill-create-url': '' }} />
        </>}
        {mode === 'dir' && <>
          <label htmlFor="my-skill-create-dir">{t('skill_modal.dir', '源目录')}</label>
          <Field id="my-skill-create-dir" value={srcDir} onChange={() => {}}
            readOnly ariaLabel={t('skill_modal.dir', '源目录')}
            placeholder={t('skill_modal.dir_none', '（未选择）')}
            attrs={{ 'data-my-skill-create-dir': '' }} />
          <Button size="sm" label={t('skill_modal.dir_pick_btn', '选择文件夹')}
            loading={picking} disabled={busy || picking} attrs={{ 'data-my-skill-create-dir-pick': '' }}
            onClick={() => { void pickDirectory(); }} />
        </>}
        {error && <p className="marketplace-operation-error" role="alert" data-my-skill-create-error>{error}</p>}
      </form>
    </ContactsDialog>
  );
}

function SkillsCatalog({ t, lang, accountGeneration, onOpenSecurity }: { t: T; lang: string; accountGeneration: { current: number }; onOpenSecurity?: (skillId?: string) => void }) {
  const loader = useCallback(() => listSkills(), []);
  const { rows, state, error, load } = useReadList<Skill>(loader, accountGeneration);
  const [toggle, setToggle] = useState<{ skill: Skill; next: boolean; dependents: string[] } | null>(null);
  const [skillOwners, setSkillOwners] = useState<AgentSkillOwner[]>([]);
  const [toggleBusy, setToggleBusy] = useState(false);
  const [toggleError, setToggleError] = useState('');
  const [toggleNotice, setToggleNotice] = useState('');
  const toggleLock = useRef(false);
  const alive = useRef(true);
  useEffect(() => () => { alive.current = false; }, []);
  useEffect(() => {
    let cancelled = false;
    const generation = accountGeneration.current;
    void listAgentSkillOwners().then((owners) => {
      if (!cancelled && generation === accountGeneration.current) setSkillOwners(owners);
    }).catch(() => { /* the regular toggle still works when dependency lookup is unavailable */ });
    return () => { cancelled = true; };
  }, [accountGeneration]);

  const confirmToggle = useCallback(async () => {
    const pending = toggle;
    if (!pending || toggleLock.current || toggleBusy) return;
    const generation = accountGeneration.current;
    const skillId = pending.skill.id;
    const next = pending.next;
    toggleLock.current = true;
    setToggleBusy(true);
    setToggleError('');
    try {
      const result = await setSkillEnabled(skillId, next);
      if (!alive.current || generation !== accountGeneration.current) return;
      if (!result.ok || result.enabled !== next) {
        setToggleError(t('rendererNext.connections.toggleRejected', '宿主拒绝了这次启停。'));
        await load(true);
        return;
      }
      const readback = await load(true);
      if (!alive.current || generation !== accountGeneration.current) return;
      const row = readback?.find(skill => skill.id === skillId);
      if (!row || row.enabled !== next) {
        setToggleError(t('rendererNext.connections.toggleReadbackMismatch', '宿主未读回新的启用状态，未显示成功。'));
        return;
      }
      setToggle(null);
      setToggleNotice(next
        ? t('rendererNext.connections.skillEnabledReceipt', '已读回：技能已启用。')
        : t('rendererNext.connections.skillDisabledReceipt', '已读回：技能已停用。'));
    } catch (cause) {
      if (alive.current && generation === accountGeneration.current) {
        setToggleError(errorText(cause));
        await load(true);
      }
    } finally {
      toggleLock.current = false;
      if (alive.current && generation === accountGeneration.current) setToggleBusy(false);
    }
  }, [accountGeneration, load, t, toggle, toggleBusy]);

  const grouped = useMemo(() => {
    const order = ['builtin', 'platform', 'custom', 'system', 'other'];
    const map = new Map<string, Skill[]>();
    for (const skill of rows) {
      const key = skill.bundled ? 'builtin'
        : skill.source === 'marketplace' ? 'platform'
          : skill.source === 'custom' ? 'custom'
            : skill.source === 'system' ? 'system' : 'other';
      const list = map.get(key) || [];
      list.push(skill);
      map.set(key, list);
    }
    return order.filter((key) => map.has(key)).map((key) => [key, map.get(key)!] as const);
  }, [rows]);
  const securityCounts = useMemo(() => skillSecurityCounts(rows), [rows]);
  const hasSecurity = rows.some(skill => Boolean(skill.security?.status));
  const securityParts = [
    t('skills.security_summary_label', '安全检查'),
    t('skills.security_summary_verified', '{n} 个技能已通过安检', { n: securityCounts.verified }),
  ];
  if (securityCounts.risk) securityParts.push(t('skills.security_summary_risk', '{n} 个有提示', { n: securityCounts.risk }));
  if (securityCounts.waived) securityParts.push(t('skills.security_summary_waived', '{n} 个已人工放行', { n: securityCounts.waived }));
  if (securityCounts.withheld) securityParts.push(t('skills.security_summary_withheld', '{n} 个未通过', { n: securityCounts.withheld }));
  if (securityCounts.unchecked) securityParts.push(t('skills.security_summary_unchecked', '{n} 个待检查', { n: securityCounts.unchecked }));
  return (
    <section className="skills-catalog" data-skills aria-labelledby="skills-title">
      <header className="plugin-header">
        <div>
          <h2 id="skills-title">{t('rendererNext.connections.skillsTitle', '技能目录')}</h2>
        </div>
        <Button iconOnly icon="refresh" label={t('rendererNext.refreshSkills', '刷新技能目录')}
          attrs={{ 'data-skills-refresh': '' }}
          onClick={() => void load()} disabled={state === 'loading'} />
      </header>
      {state === 'loading' && <div className="state-row" role="status" data-skills-status="loading"><Icon name="loader" />{t('rendererNext.connections.skillsLoading', '正在读取技能目录…')}</div>}
      {state === 'error' && (
        <div className="state-card plugin-error" role="alert" data-skills-status="error">
          <Icon name="x-circle" />
          <div><strong>{t('rendererNext.connections.skillsFailed', '读取技能目录失败')}</strong><p>{error}</p></div>
          <Button size="sm" role="secondary" label={t('rendererNext.retry', '重试')}
            attrs={{ 'data-skills-retry': '' }} onClick={() => void load()} />
        </div>
      )}
      {state === 'ready' && !rows.length && (
        <div className="empty-thread" data-skills-status="empty">
          <Icon name="book-open" />
          <h3>{t('rendererNext.connections.skillsEmpty', '还没有技能')}</h3>
        </div>
      )}
      {toggleNotice && state === 'ready' && <p className="task-continuation-ok" role="status" data-skills-toggle-receipt>{toggleNotice}</p>}
      {state === 'ready' && hasSecurity && (
        <div className={`skills-security-summary${securityCounts.withheld || securityCounts.risk ? ' needs-attention' : ''}`} data-skills-security-summary>
          <span className="skills-security-summary-text">{securityParts.join(' · ')}</span>
          {onOpenSecurity && <Button size="sm" role="ghost" label={t('skills.security_view', '查看安全与信任')}
            attrs={{ 'data-skills-security-open': '' }} onClick={() => onOpenSecurity()} />}
        </div>
      )}
      {state === 'ready' && grouped.map(([group, items]) => (
        <div key={group} className="skills-group" data-skills-group={group}>
          <h3>{t(`rendererNext.connections.skillOrigin.${group}`, group)} <span className="count">{items.length}</span></h3>
          <div className="skills-list">
            {items.map(skill => {
              const description = lang === 'zh' ? skill.description_zh || skill.description_en : skill.description_en;
              const security = skillSecurityLabel(skill, t);
              const status = skillEnabledLabel(skill, t);
              const action = skill.enabled ? t('rendererNext.connections.disable', '停用') : t('rendererNext.connections.enable', '启用');
              const verdictKey = skillVerdictKey(skill);
              const verdict = skill.security?.verdict;
              const withheld = verdictKey === 'blocked' || verdictKey === 'paused';
              const overridden = verdictKey === 'blocked_overridden';
              const unchecked = verdictKey === 'unchecked';
              const hint = withheld
                ? t(withheldHintKey(skill.security?.reason), '安全检查未放行，到「设置 · 安全与信任」查看原因。')
                : overridden && verdict?.overrideUntil
                  ? t('skills.security_override_chip_hint', '已人工放行，到期后恢复拦截')
                  : unchecked ? t('skills.security_unchecked_hint', '尚未检查') : '';
              return (
                <article key={skill.id} className="skill-card" data-skill-id={skill.id}>
                  <div className="skill-card-heading">
                    <span className="skill-card-icon"><Icon name="book-open" /></span>
                    <h4>{skill.name}</h4>
                  </div>
                  {description && <p className="skill-card-description">{description}</p>}
                  {skill.security?.status && (withheld || overridden || unchecked) && (
                    <div className="skill-card-chips">
                      {withheld && <span className="skill-card-chip is-withheld" title={hint}
                        data-skill-security-chip="withheld">{t('skills.security_withheld', '未通过安检')}</span>}
                      {overridden && verdict?.overrideUntil && <span className="skill-card-chip is-overridden" title={hint}
                        data-skill-security-chip="overridden">
                        {t('skills.security_override_chip', '已人工放行至 {time}', { time: formatDay(verdict.overrideUntil) })}
                      </span>}
                      {unchecked && <span className="skill-card-chip is-unchecked" title={hint}
                        data-skill-security-chip="unchecked">{t('skills.security_unchecked_chip', '尚未检查')}</span>}
                    </div>
                  )}
                  <div className="skill-card-footer">
                    <div className="skill-card-metadata">
                      <span className="skill-card-status" data-skill-enabled data-enabled={skill.enabled}>{status}</span>
                      <span>{skillOrigin(skill, t)}{skill.version ? ` · v${skill.version}` : ''}</span>
                      {security && security !== status && (onOpenSecurity
                        ? <Button size="sm" role="ghost" icon={verdictKey === 'pass' ? 'shield-check' : 'shield'}
                            className="skill-card-security" label={security}
                            title={hint || false} attrs={{ 'data-skill-security': skill.id }}
                            onClick={() => onOpenSecurity(skill.id)} />
                        : <span className="skill-card-security" title={hint || undefined}>{security}</span>)}
                    </div>
                    <Button size="sm" role="secondary" label={action}
                      attrs={{ 'aria-label': `${action} · ${skill.name}`, 'data-skill-toggle': skill.enabled ? 'disable' : 'enable' }}
                      disabled={toggleBusy}
                      onClick={() => {
                        setToggleError(''); setToggleNotice('');
                        setToggle({
                          skill, next: !skill.enabled,
                          dependents: skill.enabled ? dependentAgentNames(skill, skillOwners) : [],
                        });
                      }} />
                  </div>
                </article>
              );
            })}
          </div>
        </div>
      ))}
      {toggle && (
        <ToggleConfirm t={t} kind="skill" name={toggle.skill.name} next={toggle.next}
          busy={toggleBusy} error={toggleError} dependents={toggle.dependents}
          onCancel={() => { if (!toggleBusy) { setToggle(null); setToggleError(''); } }} onConfirm={() => void confirmToggle()} />
      )}
    </section>
  );
}
