import { useEffect, useId, useRef, useState } from 'react';
import { listWorkspaceResources, listWorkspaceTemplates, pickWorkspaceDirectory, type SpaceItem } from '../api/spaces';
import { workspaceCreationSchema, type WorkspaceCreation } from '../../../shared/workspace-creation-contract';
import type { useI18n } from '../i18n';
import { SettingsConfirm } from './DesktopSettingsControls';
import { Button, Checkbox, Field, SharedField } from './SharedFormControls';

type T = ReturnType<typeof useI18n>['t'];
const types = workspaceCreationSchema.shape.space_type.unwrap().options;
const roleFields = ['primary_template_id', 'secondary_template_1', 'secondary_template_2'];

export function readWorkspaceConfiguration(form: HTMLFormElement, assistantId?: string) {
  const fields = new FormData(form);
  const value = (name: string) => String(fields.get(name) ?? '').trim() || undefined;
  const roleIds = [...new Set(roleFields.map(value).filter((id): id is string => Boolean(id)))];
  return workspaceCreationSchema.parse({
    assistantId, name: value('name'), space_type: value('space_type'),
    sustained_outcome: value('sustained_outcome'), instructions: value('instructions'),
    primary_template_id: roleIds[0], secondary_template_ids: roleIds.slice(1),
    projectDir: value('projectDir'),
    extra_agents: fields.has('resources_loaded') ? fields.getAll('extra_agents') : undefined,
    extra_skills: fields.has('resources_loaded') ? fields.getAll('extra_skills') : undefined,
  });
}

export function workspaceResourceChanges(previous: string[] | undefined, selected: string[] | undefined) {
  if (!selected) return undefined;
  const old = new Set(previous ?? []);
  const next = new Set(selected);
  const add = [...next].filter(id => !old.has(id));
  const remove = [...old].filter(id => !next.has(id));
  return add.length || remove.length ? { add, remove } : undefined;
}

export function WorkspaceAction({ label, onClick, marker, role = 'secondary', disabled = false, attrs }: {
  label: string; onClick: () => void; marker: string; role?: 'primary' | 'secondary'; disabled?: boolean;
  attrs?: Record<string, string>;
}) {
  return <span><Button label={label} role={role} size="sm" disabled={disabled} onClick={onClick}
    attrs={{ 'data-workspace-action': marker, ...attrs }} /></span>;
}

export function WorkspaceSelect({ id, name, label, value, options, onChange, attrs }: {
  id: string; name: string; label: string; value: string;
  options: { value: string; label: string }[]; onChange: (value: string) => void; attrs?: Record<string, string>;
}) {
  return <label htmlFor={id}>{label}
    <SharedField kind="select" id={id} ariaLabel={label} value={value} options={options}
      onChange={onChange} attrs={{ name, ...attrs }} />
  </label>;
}

function resourceRows(
  rows: { id: string; name: string; enabled?: boolean }[], included: string[], unavailable: string,
) {
  const enabled = rows.filter(row => row.enabled !== false || included.includes(row.id));
  const known = new Set(enabled.map(row => row.id));
  return [...enabled, ...included.filter(id => !known.has(id)).map(id => ({ id, name: id, enabled: false }))]
    .map(row => ({ ...row, name: row.enabled === false ? row.name + ' · ' + unavailable : row.name }));
}

export function WorkspaceConfiguration({ initial, ownerId, seed, roleIds, onRolesChange, fixedCapabilities = false,
  resourcesRevision = 0, t }: {
  initial?: SpaceItem; ownerId?: string; seed?: Partial<WorkspaceCreation>; roleIds?: string[];
  onRolesChange?: (roles: string[]) => void; fixedCapabilities?: boolean; resourcesRevision?: number; t: T;
}) {
  const id = useId();
  const [templates, setTemplates] = useState<Awaited<ReturnType<typeof listWorkspaceTemplates>>>([]);
  const [resources, setResources] = useState<Awaited<ReturnType<typeof listWorkspaceResources>>>();
  const [catalogError, setCatalogError] = useState(false);
  const [revision, setRevision] = useState(0);
  const [directory, setDirectory] = useState(initial?.project_dir ?? '');
  const [pendingDirectory, setPendingDirectory] = useState<string>();
  const [picking, setPicking] = useState(false);
  const [directoryError, setDirectoryError] = useState(false);
  const [localRoles, setLocalRoles] = useState([
    initial?.primary_template_id || initial?.template_id || seed?.primary_template_id || '',
    initial?.secondary_template_ids?.[0] || seed?.secondary_template_ids?.[0] || '',
    initial?.secondary_template_ids?.[1] || seed?.secondary_template_ids?.[1] || '',
  ]);
  const roles = roleIds ?? localRoles;
  const mounted = useRef(false);

  useEffect(() => {
    mounted.current = true;
    let current = true;
    setCatalogError(false);
    if (!fixedCapabilities) {
      void Promise.allSettled([listWorkspaceTemplates(), listWorkspaceResources()]).then(([roleResult, resourceResult]) => {
        if (!current) return;
        if (roleResult.status === 'fulfilled') setTemplates(roleResult.value);
        if (resourceResult.status === 'fulfilled') setResources(resourceResult.value);
        if ([roleResult, resourceResult].some(result => result.status === 'rejected')) setCatalogError(true);
      });
    }
    return () => { current = false; mounted.current = false; };
  }, [fixedCapabilities, resourcesRevision, revision]);

  async function chooseDirectory() {
    if (picking) return;
    setPicking(true);
    setDirectoryError(false);
    try {
      const path = await pickWorkspaceDirectory(t('ws.project_dir_pick'));
      if (path && mounted.current) setPendingDirectory(path);
    } catch {
      if (mounted.current) setDirectoryError(true);
    } finally {
      if (mounted.current) setPicking(false);
    }
  }

  function roleOptions(index: number) {
    const current = roles[index] || '';
    const options = templates.filter(template => !roles.includes(template.templateId) || current === template.templateId)
      .map(template => ({ value: template.templateId, label: t(template.nameKey ?? '', template.name) }));
    if (current && !options.some(option => option.value === current)) options.unshift({ value: current, label: current });
    return [{ value: '', label: t('rendererNext.workspaceSetup.noRole') }, ...options];
  }

  const selectedAgents = initial?.extra_agents ?? seed?.extra_agents ?? [];
  const selectedSkills = initial?.extra_skills ?? seed?.extra_skills ?? [];
  const list = (rows: { id: string; name: string }[], name: 'extra_agents' | 'extra_skills', selected: string[]) => (
    rows.length ? <div className="workspace-setup-resources">{rows.map(({ id: resourceId, name: label }) => (
      <label key={resourceId}>
        <span><Checkbox id={id + '-' + name + '-' + resourceId} label={label} name={name}
          optionValue={resourceId} defaultValue={selected.includes(resourceId)} /></span><span>{label}</span>
      </label>
    ))}</div> : <p className="section-empty">{t('rendererNext.workspaceSetup.emptyResources')}</p>
  );

  return <>
    <label htmlFor={id + '-name'}>{t('rendererNext.botWorkspace.spaceName')}
      <span><Field id={id + '-name'} required defaultValue={initial?.name ?? seed?.name}
        attrs={{ name: 'name', maxlength: 48, 'data-bot-workspace-name': '' }} /></span>
    </label>
    <label htmlFor={id + '-goal'}>{t('rendererNext.workspaceSetup.goal')}
      <span><Field id={id + '-goal'} defaultValue={initial?.sustained_outcome ?? seed?.sustained_outcome}
        attrs={{ name: 'sustained_outcome', maxlength: 200, 'data-workspace-outcome': '' }} /></span>
    </label>
    <details className="workspace-advanced" data-workspace-advanced>
      <summary>{t('rendererNext.session.advanced')}</summary>
      <label htmlFor={id + '-kind'}>{t('rendererNext.workspaceSetup.type')}
        <span><Field kind="select" id={id + '-kind'} ariaLabel={t('rendererNext.workspaceSetup.type')}
          defaultValue={initial?.space_type ?? seed?.space_type ?? types[0]}
          options={types.map(key => ({ value: key, label: t('ws.space_type.' + key) }))}
          attrs={{ name: 'space_type', 'data-workspace-type': '' }} /></span>
      </label>
      <label htmlFor={id + '-instructions'}>{t('rendererNext.workspaceSetup.instructions')}
        <span><Field kind="textarea" id={id + '-instructions'} defaultValue={initial?.instructions ?? seed?.instructions}
          attrs={{ name: 'instructions', rows: 3, maxlength: 4000, 'data-workspace-instructions': '' }} /></span>
      </label>
      {!fixedCapabilities && roleFields.map((field, index) => <WorkspaceSelect key={field} id={id + '-' + field} name={field}
        value={roles[index] || ''} options={roleOptions(index)}
        label={index === 0 ? t('ws.primary_role') : t('ws.secondary_role') + ' ' + index}
        attrs={index === 0 ? { 'data-workspace-role': '' } : { 'data-workspace-secondary-role': String(index) }}
        onChange={value => {
          const next = Array.from({ length: roleFields.length }, (_unused, i) => i === index ? value : roles[i] || '');
          setLocalRoles(next);
          onRolesChange?.(next);
        }} />)}
      {!fixedCapabilities && <details>
        <summary>{t('ws.ability_config')}</summary>
        {resources && <>
          <input type="hidden" name="resources_loaded" value="1" />
          <h3>{t('rendererNext.assistants')}</h3>
          {list(resourceRows(resources.agents.filter(agent => agent.agent_id !== ownerId && agent.agent_id !== 'commander')
            .map(agent => ({ id: agent.agent_id, name: agent.name,
              enabled: agent.enabled !== false && !agent.hub_disabled && agent.interaction_mode !== 'management_only' })),
          selectedAgents, t('templates.ref_unavailable')), 'extra_agents', selectedAgents)}
          <h3>{t('connections.tab.skills')}</h3>
          {list(resourceRows(resources.skills, selectedSkills, t('templates.ref_unavailable')), 'extra_skills', selectedSkills)}
        </>}
        {!resources && !catalogError && <p role="status">{t('common.loading')}</p>}
      </details>}
      <div className="workspace-setup-directory">
        <strong>{t('ws.project_dir_label')}</strong>
        <span>{directory.split(/[\\/]+/).filter(Boolean).at(-1) || t('ws.project_dir_none')}</span>
        {directory && <input type="hidden" name="projectDir" value={directory} />}
        <WorkspaceAction label={t(directory ? 'ws.project_dir_change' : 'ws.project_dir_pick_short')}
          marker="pick-directory" disabled={picking} onClick={() => void chooseDirectory()} />
        {directory && <WorkspaceAction label={t('ws.project_dir_clear')} marker="clear-directory" onClick={() => setDirectory('')} />}
        {directoryError && <p role="alert">{t('rendererNext.workspaceSetup.directoryFailed')}</p>}
      </div>
    </details>
    {catalogError && <div role="alert">{t('rendererNext.workspaceSetup.catalogFailed')}
      <WorkspaceAction label={t('rendererNext.retry')} marker="retry-catalog" onClick={() => setRevision(current => current + 1)} />
    </div>}
    {pendingDirectory && <SettingsConfirm t={t} title={t('ws.project_dir_trust_title')}
      description={t('ws.project_dir_trust_message')} action={t('ws.project_dir_trust_ok')}
      onClose={() => setPendingDirectory(undefined)}
      onConfirm={() => { setDirectory(pendingDirectory); setPendingDirectory(undefined); }} />}
  </>;
}
