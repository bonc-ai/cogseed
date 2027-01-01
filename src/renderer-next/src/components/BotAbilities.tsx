import { useEffect, useState } from 'react';
import { getAgentDetail, updateBotAbilities } from '../api/agents';
import { listConnectors, listOpenSkills, listSkills } from '../api/connections';
import { listPackages } from '../api/packages';
import type { useI18n } from '../i18n';
import { Field, SharedButton, Switch } from './SharedFormControls';

export type AbilityArea = 'skills' | 'plugins' | 'mcp' | 'kb' | 'recall';
type T = ReturnType<typeof useI18n>['t'];
type Item = { id: string; title: string; available: boolean; owned?: boolean };

async function catalog(id?: string) {
  const [agent, skills, packages, open, connectors] = await Promise.all([
    id ? getAgentDetail(id, true) : undefined, listSkills(), listPackages(), listOpenSkills(), listConnectors(),
  ]);
  if (id && agent?.agent_id !== id) throw new Error('Assistant changed');
  const local: Item[] = skills.filter(s => s.source !== 'system' && (!s.ownerAgent || s.ownerAgent === id))
    .map(s => ({ id: s.id, title: s.name || s.id, owned: Boolean(s.ownerAgent),
      available: s.enabled && s.security?.verdict?.loadable !== false }));
  for (const key of agent?.owned_skill_ids ?? []) {
    const existing = local.find(row => row.id === key);
    if (existing) existing.owned = true;
    else local.push({ id: key, title: key, available: true, owned: true });
  }
  const installed = new Map(packages.map(p => [p.name, p]));
  const plugins: Item[] = open.flatMap(s => {
    const pkg = s.package_name && installed.get(s.package_name);
    if (!pkg || local.some(row => row.id === s.id)) return [];
    return [{ id: s.id, title: [...new Set([pkg.display_name || pkg.name, s.name || s.id])].join(' · '),
      available: pkg.enabled && s.package_enabled !== false && s.enabled !== false }];
  });
  const tools: Item[] = connectors.map(c => ({ id: c.id, title: c.display_name || c.id, available: c.enabled !== false }));
  const openPackageNames = new Set(open.filter(row => plugins.some(p => p.id === row.id)).map(row => row.package_name));
  return { agent, local, plugins, tools, packages, openPackageNames };
}
type Data = Awaited<ReturnType<typeof catalog>>;

export function BotAbilities({ id, t, readOnly, manage }: {
  id?: string; t: T; readOnly?: boolean; manage: (area: AbilityArea) => void;
}) {
  const [data, setData] = useState<Data>();
  const [state, setState] = useState<'loading'|'ready'|'saving'|'failed'|'saved'>('loading');
  const [revision, reload] = useState(0);
  const [instructions, setInstructions] = useState<string>();
  const [search, setSearch] = useState('');
  useEffect(() => {
    let alive = true;
    setState('loading');
    setData(undefined);
    setInstructions(undefined);
    void catalog(id).then(result => {
      if (alive) { setData(result); setState('ready'); }
    }, () => { if (alive) setState('failed'); });
    return () => { alive = false; };
  }, [id, revision]);
  const retry = <SharedButton role="ghost" label={t('common.retry')} onClick={() => reload(v => v + 1)} />;
  if (state === 'failed') return <div role="alert">{t('botAbilities.failed')}{retry}</div>;
  if (!data || (id && data.agent?.agent_id !== id)) return <p role="status">{t('common.loading')}</p>;
  const { agent, local, plugins, tools, packages, openPackageNames } = data;
  const editable = !!id && agent?.source === 'custom' && !readOnly && !agent.creator_binding
    && (!agent.runtime || agent.runtime.kind === 'in_process');
  const busy = state === 'saving';
  const profile = agent?.profile as { memory?: Array<{title?: string; description?: string}> } | undefined;
  const memories = Array.isArray(profile?.memory) ? profile.memory.map(row => row?.title || row?.description).filter(Boolean) : [];
  const skills = agent?.skill_list ?? [];
  const inherited = agent?.enabled_connectors == null;
  const connectors = agent?.enabled_connectors ?? tools.filter(row => row.available).map(row => row.id);
  async function save(change: Parameters<typeof updateBotAbilities>[2]) {
    if (!editable || !agent || !id || busy) return;
    setState('saving');
    try {
      const updated = await updateBotAbilities(id, agent, change);
      if (updated.agent_id !== id) throw new Error('Assistant changed');
      setData(old => old && { ...old, agent: { ...updated, profile: agent.profile, owned_skill_ids: agent.owned_skill_ids } });
      if (change.workflow !== undefined) setInstructions(undefined);
      setState('saved');
    } catch { setState('failed'); }
  }
  const matches = (text: string) => text.toLocaleLowerCase().includes(search.trim().toLocaleLowerCase());
  function group(area: 'skills'|'plugins'|'mcp', rows: Item[]) {
    const isTool = area === 'mcp';
    const ids = isTool ? connectors : skills;
    const filtered = rows.filter(row => matches(row.title + ' ' + row.id));
    return <section className="ability-section" data-capability={area}>
      <header><strong>{t('connections.tab.' + area)} · {rows.length}</strong>
        <SharedButton size="sm" role="ghost" disabled={busy} label={t('botAbilities.manage')} onClick={() => manage(area)} /></header>
      {area === 'plugins' && <p>{t('botAbilities.packageHint')}</p>}
      {isTool && id && <div className="ability-row"><span>{t('botAbilities.inherit')}</span>
        <Switch label={t('botAbilities.inherit')} checked={inherited} disabled={!editable || busy}
          onChange={on => void save({ enabled_connectors: on ? null : connectors })} /></div>}
      {filtered.map(row => {
        const checked = row.owned || ids.includes(row.id);
        const disabled = busy || !editable || !!row.owned || (!checked && !row.available);
        return <div className="ability-row" key={row.id} data-ability-id={row.id}>
          <span title={row.id}>{row.title}
            {row.owned && <small>{t('botAbilities.private')}</small>}
            {!row.available && <small>{t('rendererNext.connections.disabled')}</small>}
          </span>
          {id && <Switch label={row.title} checked={checked} disabled={disabled} onChange={on => {
            const next = on ? [...ids, row.id] : ids.filter(x => x !== row.id);
            void save(isTool ? { enabled_connectors: next } : { skill_list: next });
          }} />}
        </div>;
      })}
      {area === 'plugins' && packages.filter(pkg => !openPackageNames.has(pkg.name) && matches(pkg.name)).map(pkg =>
        <div className="ability-row" key={pkg.name}>{pkg.display_name || pkg.name}<small>{t('botAbilities.global')}</small></div>)}
      {!rows.length && (area !== 'plugins' || !packages.length) && <p>{t('botAbilities.empty')}</p>}
    </section>;
  }
  return <div className="bot-abilities">
    {agent && <details>
      <summary>{t('botAbilities.instructions')}</summary>
      {instructions === undefined ? <>
        <p>{agent.workflow}</p>
        {editable && <SharedButton size="sm" role="ghost" label={t('common.edit')} disabled={busy} onClick={() => setInstructions(agent.workflow ?? '')} />}
      </> : <>
        <Field kind="textarea" id="bot-role-instructions" value={instructions} disabled={busy}
          ariaLabel={t('botAbilities.instructions')} attrs={{ maxLength: 8000 }} onChange={setInstructions} />
        <div className="ability-row">
          <SharedButton size="sm" role="ghost" label={t('common.cancel')} disabled={busy} onClick={() => setInstructions(undefined)} />
          <SharedButton size="sm" label={t('common.save')} disabled={busy || !editable || !instructions.trim()}
            onClick={() => void save({ workflow: instructions })} />
        </div>
      </>}
    </details>}
    {!!memories.length && <details><summary>{t('memory.title')} · {memories.length}</summary>
      {memories.map((text,i) => <p key={i}>{text}</p>)}</details>}
    {id && !editable && <p>{t('botAbilities.readOnly')}</p>}
    {state === 'saved' && <p role="status">{t('botAbilities.saved')}</p>}
    <input type="search" aria-label={t('botAbilities.search')} placeholder={t('botAbilities.search')}
      value={search} onChange={event => setSearch(event.target.value)} />
    {group('skills', local)}
    {group('plugins', plugins)}
    {group('mcp', tools)}
    <div className="ability-row">
      <SharedButton role="ghost" label={t('botAbilities.knowledge')} disabled={busy} onClick={() => manage('kb')} />
      <SharedButton role="ghost" label={t('botAbilities.assets')} disabled={busy} onClick={() => manage('recall')} />
    </div>
  </div>;
}
