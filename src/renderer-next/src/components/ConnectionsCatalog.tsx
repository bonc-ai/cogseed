import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { listConnectors, listSkills, setConnectorEnabled, setSkillEnabled, type Connector, type Skill } from '../api/connections';
import type { AgentSummary } from '../api/agents';
import type { useI18n } from '../i18n';
import { Avatar } from './Avatar';
import { formatDay, skillSecurityCounts, skillVerdictKey, withheldHintKey } from '../securityView';
import { useConnectorSetup } from './ConnectorSetup';
import { Button } from './SharedFormControls';
import { ContactsDialog } from './ContactsDialog';
import { ExternalAgentsCatalog } from './ExternalAgentsCatalog';
import { Icon } from './Icon';
import { MessagingCatalog } from './MessagingCatalog';
import { NavigationTabs } from './NavigationTabs';
import { PluginManager } from './PluginManager';

type T = ReturnType<typeof useI18n>['t'];
type LoadState = 'loading' | 'ready' | 'error';
const tabs = ['agents', 'external', 'mcp', 'plugins', 'skills', 'touchpoints'] as const;
type Tab = typeof tabs[number];

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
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
  initialPackage, onOpenEducation, onEducationSignIn, onOpenSecurity,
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
  initialPackage?: string;
  onOpenEducation: (id: string) => void;
  onEducationSignIn: () => Promise<void>;
  onOpenSecurity?: (skillId?: string) => void;
}) {
  const [tab, setTab] = useState<Tab>(initialPackage ? 'plugins' : 'agents');
  const items = useMemo(() => tabs.map(value => ({
    value,
    label: value === 'external' ? t('rendererNext.externalAgents.title', '外接智能体') : t(`connections.tab.${value}`, value),
    attrs: {
      id: `connections-catalog-tab-${value}`,
      'aria-controls': 'connections-catalog-panel',
      'data-bot-connections-tab': value,
    },
  })), [t]);

  return (
    <section className="module-layout connections-catalog" data-connections-page>
      <NavigationTabs label={t('sidebar.connections', '智能体 / 技能 / 连接')} value={tab} items={items} onChange={setTab} />
      <div id="connections-catalog-panel" className="module-content" role="tabpanel" aria-labelledby={`connections-catalog-tab-${tab}`}
        data-bot-connections-panel={tab}>
        {tab === 'agents' && <section className="plugin-page" aria-labelledby="connections-agents-title">
          <header className="plugin-header">
            <h2 id="connections-agents-title">{t('connections.tab.agents', '智能体')}</h2>
            <button type="button" className="icon-button" aria-label={t('common.refresh', '刷新')}
              title={t('common.refresh', '刷新')} onClick={() => void onRefreshAgents()} disabled={agentsState === 'loading'}>
              <Icon name="refresh" />
            </button>
          </header>
          {agentsState === 'loading' && <p className="state-row" role="status">{t('rendererNext.loadingAssistants', '正在读取助手目录…')}</p>}
          {agentsState === 'error' && <p className="state-row" role="alert">{t('rendererNext.assistantLoadFailed', '无法读取助手')}</p>}
          {agentsState === 'ready' && (agents.length ? <ul className="agent-directory">
            {agents.map(agent => <li key={agent.agent_id} data-connection-agent-id={agent.agent_id}>
              <Avatar identity={agent} size={34} catalogLoaded={catalogLoaded} />
              <strong>{agent.name}</strong>
              {availableAgentIds.has(agent.agent_id) && <button type="button" className="text-button"
                onClick={() => onOpenAssistant(agent.agent_id)}>{t('rendererNext.nav.openConversation', '打开助手')}</button>}
            </li>)}
          </ul> : <p className="state-row">{t('rendererNext.noAssistants', '还没有助手')}</p>)}
        </section>}
        {tab === 'external' && <ExternalAgentsCatalog t={t} accountGeneration={accountGeneration} onRefreshAgents={onRefreshAgents} />}
        {tab === 'plugins' && <PluginManager t={t} lang={lang} initialPackage={initialPackage}
          onOpenEducation={onOpenEducation} onEducationSignIn={onEducationSignIn} />}
        {tab === 'touchpoints' && <MessagingCatalog t={t} accountGeneration={accountGeneration} />}
        {tab === 'mcp' && <McpCatalog t={t} accountGeneration={accountGeneration} />}
        {tab === 'skills' && <SkillsCatalog t={t} lang={lang} accountGeneration={accountGeneration} onOpenSecurity={onOpenSecurity} />}
      </div>
    </section>
  );
}

function ToggleConfirm({ t, kind, name, next, busy, error, onCancel, onConfirm }: {
  t: T; kind: 'connector' | 'skill'; name: string; next: boolean; busy: boolean; error: string;
  onCancel: () => void; onConfirm: () => void;
}) {
  const noun = kind === 'connector'
    ? t('rendererNext.connections.connectorNoun', '连接器')
    : t('rendererNext.connections.skillNoun', '技能');
  return (
    <ContactsDialog
      title={next
        ? t('rendererNext.connections.confirmEnableTitle', '启用{noun}「{name}」？', { noun, name })
        : t('rendererNext.connections.confirmDisableTitle', '停用{noun}「{name}」？', { noun, name })}
      description={t('rendererNext.connections.confirmToggleDescription', '确认后只改变启用状态；不会连接、运行或修改工具与技能内容。')}
      onClose={onCancel}
      initialFocus="[data-connection-toggle-cancel]"
      footer={<>
        <button type="button" className="secondary-button" data-connection-toggle-cancel disabled={busy} onClick={onCancel}>{t('common.cancel', '取消')}</button>
        <button type="button" className="primary-button" data-connection-toggle-confirm disabled={busy} onClick={onConfirm}>
          {busy ? t('rendererNext.connections.toggling', '正在提交…') : next ? t('rendererNext.connections.enable', '启用') : t('rendererNext.connections.disable', '停用')}
        </button>
      </>}>
      <div data-connection-toggle-dialog={kind}>
        <p>{t('rendererNext.connections.toggleTarget', '目标：{name}', { name })}</p>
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
  const enabledCount = rows.filter((row) => row.enabled !== false).length;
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
        <div>
          <p className="eyebrow">{t('connections.tab.mcp', 'MCP与工具')}</p>
          <h2 id="mcp-title">{t('rendererNext.connections.mcpTitle', 'MCP 与工具')}</h2>
        </div>
        {setup.custom}
        <Button iconOnly icon="refresh" label={t('rendererNext.refresh')} attrs={{ 'data-mcp-refresh': '' }}
          onClick={() => { void load(); setup.reload(); }} disabled={state === 'loading'} />
      </header>
      {setup.feedback}
      {state === 'loading' && <div className="state-row" role="status" data-mcp-status="loading"><Icon name="loader" />{t('rendererNext.connections.mcpLoading', '正在读取 MCP 目录…')}</div>}
      {state === 'error' && (
        <div className="state-card plugin-error" role="alert" data-mcp-status="error">
          <Icon name="x-circle" />
          <div><strong>{t('rendererNext.connections.mcpFailed', '读取 MCP 目录失败')}</strong><p>{error}</p></div>
          <button type="button" className="text-button" data-mcp-retry onClick={() => void load()}>{t('rendererNext.retry', '重试')}</button>
        </div>
      )}
      {state === 'ready' && !rows.length && !available.length && (
        <div className="empty-thread" data-mcp-status="empty">
          <Icon name="plug" />
          <h3>{t('rendererNext.connections.mcpEmpty', '还没有已安装的 MCP')}</h3>
        </div>
      )}
      {state === 'ready' && rows.length > 0 && (
        <>
          <p className="thread-subtitle" data-mcp-count>{t('rendererNext.connections.mcpCount', '{enabled} 启用 / {total} 已安装', { enabled: enabledCount, total: rows.length })}</p>
          {toggleNotice && <p className="task-continuation-ok" role="status" data-mcp-toggle-receipt>{toggleNotice}</p>}
          <div className="mcp-list">
            {rows.map((connector) => {
              const entry = setup.entries.find(item => item.id === connector.id);
              const tools = connector.tools_cache || [];
              const selectedTools = connector.enabled_subtools === null || connector.enabled_subtools === undefined
                ? tools
                : tools.filter((tool) => connector.enabled_subtools!.includes(tool.name));
              return (
                <article key={connector.id} className="mcp-card" data-connector-id={connector.id}>
                  <div className="plugin-detail-head">
                    <h3>{connector.display_name}</h3>
                    <span className={`plugin-status${connector.enabled !== false ? ' is-enabled' : ''}`}>
                      {connector.enabled === false ? t('rendererNext.connections.disabled', '已停用') : t('rendererNext.connections.enabled', '已启用')}
                    </span>
                  </div>
                  <dl className="plugin-facts">
                    <dt>{t('rendererNext.connections.origin', '来源')}</dt><dd>{connectorOrigin(connector, t)}</dd>
                    <dt>{t('rendererNext.connections.enabledState', '启用状态')}</dt><dd data-connector-enabled>{connector.enabled === false ? t('rendererNext.connections.disabled', '已停用') : t('rendererNext.connections.enabled', '已启用')}</dd>
                    <dt>{t('rendererNext.connections.status', '记录的连接状态')}</dt><dd>{connectorStatus(connector, t)}</dd>
                    <dt>{t('rendererNext.connections.tools', '工具')}</dt>
                    <dd data-connector-tool-count={selectedTools.length}>{t('rendererNext.connections.toolCount', '{count} 个', { count: selectedTools.length })}</dd>
                  </dl>
                  <div className="connection-card-actions">
                    {entry && setup.connectButton(entry, connector)}
                    <Button size="sm" attrs={{ 'data-connector-toggle': connector.enabled === false ? 'enable' : 'disable' }}
                      disabled={toggleBusy} onClick={() => { setToggleError(''); setToggleNotice(''); setToggle({ connector, next: connector.enabled === false }); }}
                      label={t(connector.enabled === false ? 'rendererNext.connections.enable' : 'rendererNext.connections.disable')} />
                    {setup.actions(connector)}
                  </div>
                  {selectedTools.length > 0 && (
                    <ul className="mcp-tools">
                      {selectedTools.map((tool) => <li key={tool.name} data-connector-tool={tool.name}>{tool.name}</li>)}
                    </ul>
                  )}
                </article>
              );
            })}
          </div>
        </>
      )}
      {state === 'ready' && available.length > 0 && <>
        <h3>{t('connectors.group.available')}</h3>
        <div className="mcp-list">
          {available.map(entry => <article key={entry.id} className="mcp-card plugin-detail-head" data-connector-entry={entry.id}>
            <h3>{entry.display_name}</h3>
            {setup.connectButton(entry)}
          </article>)}
        </div>
      </>}
      {toggle && (
        <ToggleConfirm t={t} kind="connector" name={toggle.connector.display_name} next={toggle.next}
          busy={toggleBusy} error={toggleError}
          onCancel={() => { if (!toggleBusy) { setToggle(null); setToggleError(''); } }} onConfirm={() => void confirmToggle()} />
      )}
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

function SkillsCatalog({ t, lang, accountGeneration, onOpenSecurity }: { t: T; lang: string; accountGeneration: { current: number }; onOpenSecurity?: (skillId?: string) => void }) {
  const loader = useCallback(() => listSkills(), []);
  const { rows, state, error, load } = useReadList<Skill>(loader, accountGeneration);
  const [toggle, setToggle] = useState<{ skill: Skill; next: boolean } | null>(null);
  const [toggleBusy, setToggleBusy] = useState(false);
  const [toggleError, setToggleError] = useState('');
  const [toggleNotice, setToggleNotice] = useState('');
  const toggleLock = useRef(false);
  const alive = useRef(true);
  useEffect(() => () => { alive.current = false; }, []);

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
          <p className="eyebrow">{t('connections.tab.skills', '技能')}</p>
          <h2 id="skills-title">{t('rendererNext.connections.skillsTitle', '技能目录')}</h2>
        </div>
        <button type="button" className="icon-button" data-skills-refresh aria-label={t('rendererNext.refreshSkills', '刷新技能目录')}
          title={t('rendererNext.refreshSkills', '刷新技能目录')} onClick={() => void load()} disabled={state === 'loading'}>
          <Icon name="refresh" />
        </button>
      </header>
      {state === 'loading' && <div className="state-row" role="status" data-skills-status="loading"><Icon name="loader" />{t('rendererNext.connections.skillsLoading', '正在读取技能目录…')}</div>}
      {state === 'error' && (
        <div className="state-card plugin-error" role="alert" data-skills-status="error">
          <Icon name="x-circle" />
          <div><strong>{t('rendererNext.connections.skillsFailed', '读取技能目录失败')}</strong><p>{error}</p></div>
          <button type="button" className="text-button" data-skills-retry onClick={() => void load()}>{t('rendererNext.retry', '重试')}</button>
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
          {onOpenSecurity && <button type="button" className="text-button" data-skills-security-open
            onClick={() => onOpenSecurity()}>{t('skills.security_view', '查看安全与信任')}</button>}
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
                        ? <button type="button" className="skill-card-security text-button" data-skill-security={skill.id}
                            title={hint || undefined} onClick={() => onOpenSecurity(skill.id)}>
                            <Icon name={verdictKey === 'pass' ? 'shield-check' : 'shield'} />{security}
                          </button>
                        : <span className="skill-card-security" title={hint || undefined}>{security}</span>)}
                    </div>
                    <button type="button" className="text-button" aria-label={`${action} · ${skill.name}`}
                      data-skill-toggle={skill.enabled ? 'disable' : 'enable'} disabled={toggleBusy}
                      onClick={() => { setToggleError(''); setToggleNotice(''); setToggle({ skill, next: !skill.enabled }); }}>
                      {action}
                    </button>
                  </div>
                </article>
              );
            })}
          </div>
        </div>
      ))}
      {toggle && (
        <ToggleConfirm t={t} kind="skill" name={toggle.skill.name} next={toggle.next}
          busy={toggleBusy} error={toggleError}
          onCancel={() => { if (!toggleBusy) { setToggle(null); setToggleError(''); } }} onConfirm={() => void confirmToggle()} />
      )}
    </section>
  );
}
