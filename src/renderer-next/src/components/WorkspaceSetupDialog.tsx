import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { createWorkspace, getSpace, listWorkspaceResources, updateWorkspace, type SpaceItem } from '../api/spaces';
import {
  createHubWorkspace, installHubWorkspaceRef, installPackagedWorkspaceRefs, resolveWorkspaceTemplateRefs,
  type WorkspaceTemplateDependency, type WorkspaceTemplateRef, type WorkspaceTemplateResolution, type WorkspaceTemplateSelection,
} from '../api/workspaceTemplates';
import type { WorkspaceCreation } from '../../../shared/workspace-creation-contract';
import type { useI18n } from '../i18n';
import { isTemplateDependencyInstallable } from '../api/templateDependencies';
import { listConnectors } from '../api/connections';
import { useConnectorSetup } from './ConnectorSetup';
import { ContactsDialog } from './ContactsDialog';
import { useCreationRequest } from './useCreationRequest';
import { SettingsConfirm } from './DesktopSettingsControls';
import { readWorkspaceConfiguration, workspaceResourceChanges, WorkspaceAction, WorkspaceConfiguration } from './WorkspaceConfiguration';
import { workspaceTemplateError } from './WorkspaceTemplatePicker';
import './bot-workspace-dialog.css';

type T = ReturnType<typeof useI18n>['t'];
const refKey = (ref: WorkspaceTemplateRef) => ref.kind + ':' + ref.id;
const roleRef = (id: string): WorkspaceTemplateRef => ({ source: 'builtin', kind: 'role_template', id });
const installable = (item: WorkspaceTemplateDependency) => isTemplateDependencyInstallable(item);
const droppable = (item: WorkspaceTemplateDependency) => ['missing', 'disabled', 'incompatible'].includes(item.state);
const roleList = (primary?: string, secondary: string[] = []) => [primary ?? '', secondary[0] ?? '', secondary[1] ?? ''];

function dependencyText(t: T, item: WorkspaceTemplateDependency) {
  const key = item.state === 'ready' ? 'installed' : installable(item) ? 'not_installed' : 'ref_' + item.state;
  return t('templates.' + key);
}

function unavailableRoots(items: WorkspaceTemplateDependency[]) {
  const byRef = new Map(items.map(item => [refKey(item.ref), item]));
  return items.filter(item => item.state !== 'ready' && !installable(item)).map(item => {
    const seen = new Set<string>();
    let ref = item;
    while (ref.via && !seen.has(refKey(ref.via))) {
      seen.add(refKey(ref.via));
      const parent = byRef.get(refKey(ref.via));
      if (!parent) return refKey(ref.via);
      ref = parent;
    }
    return refKey(ref.ref);
  });
}

export function WorkspaceSetupDialog({ initial, selection, t, lang, accountGeneration, onClose, onSaved }: {
  initial?: SpaceItem; selection?: WorkspaceTemplateSelection; t: T; lang: string; accountGeneration: { current: number };
  onClose: () => void; onSaved: (space: SpaceItem) => void;
}) {
  const form = useRef<HTMLFormElement>(null);
  const mounted = useRef(false);
  const writing = useRef(false);
  const saved = useRef<string | null>(null);
  const templateRequest = useRef<string | undefined>(undefined);
  const creationRequest = useCreationRequest();
  const confirmed = useRef(false);
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState('');
  const [error, setError] = useState('');
  const [review, setReview] = useState<{ key: string; result?: WorkspaceTemplateResolution; error?: string }>();
  const [revision, setRevision] = useState(0);
  const [excluded, setExcluded] = useState<string[]>([]);
  const [confirmation, setConfirmation] = useState<'install' | 'drop'>();
  const [names, setNames] = useState<Record<string, string>>({});
  const hub = selection?.kind === 'hub' ? selection.template : undefined;
  const scenario = selection?.kind === 'scenario' ? selection.scenario : undefined;
  const seed = useMemo<Partial<WorkspaceCreation> | undefined>(() => {
    if (hub) return {
      name: (hub.suggested_name || hub.name).slice(0, 48), sustained_outcome: hub.goal.slice(0, 200),
      instructions: hub.goal.length > 200 ? [hub.goal, hub.instructions].filter(Boolean).join('\n\n').slice(0, 4000) : hub.instructions.slice(0, 4000),
    };
    if (scenario) return {
      name: t(scenario.nameKey, scenario.name), primary_template_id: scenario.suggestedPrimaryTemplateId,
      secondary_template_ids: scenario.suggestedSecondaryTemplateIds, extra_agents: scenario.suggestedExtraAgents,
      extra_skills: scenario.suggestedExtraSkills,
    };
    return undefined;
  }, [hub, scenario, t]);
  const initialRoles = roleList(initial?.primary_template_id || initial?.template_id, initial?.secondary_template_ids);
  const [roles, setRoles] = useState(() => initial ? initialRoles : roleList(seed?.primary_template_id, seed?.secondary_template_ids));
  const rolesChanged = initialRoles.some((role, index) => roles[index] !== role);
  const refs = useMemo(() => hub
    ? [...hub.role_templates, ...hub.extra_agents, ...hub.extra_skills].filter(ref => !excluded.includes(refKey(ref)))
    : initial && !rolesChanged ? [] : roles.filter(Boolean).map(roleRef),
  [excluded, hub, initial, roles, rolesChanged]);
  const connectors = useMemo(() => hub?.connector_types ?? [], [hub]);
  const setup = useConnectorSetup(t, accountGeneration, connectors.length > 0, async () => {
    const rows = await listConnectors();
    if (mounted.current) setRevision(value => value + 1);
    return rows;
  });
  const reviewKey = JSON.stringify([refs, connectors]);
  const needsReview = refs.length > 0 || connectors.length > 0;
  const resolution = review?.key === reviewKey ? review.result : undefined;
  const checkError = review?.key === reviewKey ? review.error : undefined;
  const nonReady = resolution?.items.filter(item => item.state !== 'ready') ?? [];
  const blocked = nonReady.filter(item => !installable(item));
  const pending = nonReady.filter(installable);
  const unreadyConnectors = resolution?.connectors.filter(row => row.state !== 'ready') ?? [];
  const canSubmit = Boolean(saved.current) || !needsReview || Boolean(resolution && !blocked.length && !unreadyConnectors.length);

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  useEffect(() => {
    if (!needsReview) return;
    let current = true;
    const account = accountGeneration.current;
    setReview(undefined);
    void resolveWorkspaceTemplateRefs(refs, connectors).then(result => {
      if (current && account === accountGeneration.current) setReview({ key: reviewKey, result });
    }, cause => {
      if (current && account === accountGeneration.current) setReview({ key: reviewKey, error: workspaceTemplateError(t, cause) });
    });
    // Label failures never prevent resolving dependencies. Stable IDs identify content
    // absent from the local catalog.
    void listWorkspaceResources().then(resources => {
      if (!current || account !== accountGeneration.current) return;
      setNames(Object.fromEntries([
        ...resources.agents.map(agent => ['agent:' + agent.agent_id, agent.name]),
        ...resources.skills.map(skill => ['skill:' + skill.id, skill.name]),
      ]));
    }).catch(() => {});
    return () => { current = false; };
  }, [accountGeneration, connectors, needsReview, refs, reviewKey, revision, t]);

  function dependencyName(ref: WorkspaceTemplateRef) {
    return ref.kind === 'role_template' ? t('ws.role_template.' + ref.id + '.name', ref.id) : names[refKey(ref)] || ref.id;
  }

  async function ensureDependencies(assertCurrent: () => void, authorizedInstall: boolean) {
    if (!needsReview) return;
    const attempted = new Set<string>();
    for (;;) {
      const next = await resolveWorkspaceTemplateRefs(refs, connectors);
      assertCurrent();
      setReview({ key: reviewKey, result: next });
      if (next.connectors.some(row => row.state !== 'ready')) throw new Error('connectors_not_ready');
      const missing = next.items.filter(item => item.state !== 'ready');
      if (!missing.length) return;
      if (!authorizedInstall || missing.some(item => !installable(item) || attempted.has(refKey(item.ref)))) {
        throw new Error('refs_not_ready');
      }
      const packaged = missing.filter(item => item.packaged_install);
      if (packaged.length) {
        setProgress(t('templates.installing'));
        assertCurrent();
        await installPackagedWorkspaceRefs(packaged.map(item => item.ref));
        assertCurrent();
        packaged.forEach(item => attempted.add(refKey(item.ref)));
      }
      for (const item of missing.filter(item => !item.packaged_install)) {
        setProgress(t('templates.installing') + ' ' + dependencyName(item.ref));
        assertCurrent();
        await installHubWorkspaceRef(item.ref, assertCurrent);
        attempted.add(refKey(item.ref));
      }
    }
  }

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (writing.current || !canSubmit) return;
    if (!confirmed.current && pending.length && !saved.current) {
      setConfirmation('install');
      return;
    }
    const authorizedInstall = confirmed.current;
    confirmed.current = false;
    const account = accountGeneration.current;
    const current = () => mounted.current && accountGeneration.current === account;
    const assertCurrent = () => { if (!current()) throw new Error('account changed'); };
    writing.current = true;
    setBusy(true);
    setError('');
    try {
      if (!saved.current) {
        const input = readWorkspaceConfiguration(event.currentTarget);
        await ensureDependencies(assertCurrent, authorizedInstall);
        assertCurrent();
        if (initial) {
          const sameSecondary = JSON.stringify(input.secondary_template_ids) === JSON.stringify(initial.secondary_template_ids ?? []);
          const receipt = await updateWorkspace(initial.space_id, {
            ...(input.name !== initial.name ? { name: input.name } : {}),
            space_type: input.space_type,
            sustained_outcome: input.sustained_outcome ?? '',
            instructions: input.instructions ?? '',
            ...(input.primary_template_id !== (initial.primary_template_id || initial.template_id)
              ? { primary_template_id: input.primary_template_id ?? '' } : {}),
            ...(!sameSecondary ? { secondary_template_ids: input.secondary_template_ids } : {}),
            ...(input.projectDir !== initial.project_dir ? { projectDir: input.projectDir ?? null } : {}),
            agentChanges: workspaceResourceChanges(initial.extra_agents, input.extra_agents),
            skillChanges: workspaceResourceChanges(initial.extra_skills, input.extra_skills),
          });
          saved.current = receipt.space_id;
        } else if (hub) {
          templateRequest.current ??= crypto.randomUUID();
          saved.current = await createHubWorkspace(templateRequest.current, hub, input, refs);
        } else {
          saved.current = (await createWorkspace({ ...input, requestId: creationRequest(input) })).space_id;
        }
      }
      if (!current()) return;
      const readback = await getSpace(saved.current);
      if (!current()) return;
      if (readback.space.space_id !== saved.current) throw new Error(t('rendererNext.spaces.detailFailed'));
      onSaved(readback.space);
    } catch (cause) {
      if (current()) {
        setError(saved.current ? t('rendererNext.workspaceSetup.readbackFailed') : workspaceTemplateError(t, cause));
        if (needsReview && !saved.current) setRevision(value => value + 1);
      }
    } finally {
      writing.current = false;
      if (current()) { setBusy(false); setProgress(''); }
    }
  }

  function confirm() {
    setConfirmation(undefined);
    if (confirmation === 'drop' && resolution) {
      setExcluded(previous => [...new Set([...previous, ...unavailableRoots(resolution.items)])]);
      setError('');
      return;
    }
    confirmed.current = true;
    requestAnimationFrame(() => {
      form.current?.requestSubmit();
      confirmed.current = false;
    });
  }

  const primaryLabel = busy ? progress || t('rendererNext.botWorkspace.saving') : saved.current ? t('rendererNext.retry')
    : pending.length ? t('templates.install_and_create', undefined, { what: t('ws.what_space') })
      : t(initial ? 'common.save' : 'ws.create_space');
  const hubRisk = selection?.kind === 'hub' ? selection.risk : [];
  const fillLabels = hub?.fill_ins.map(item => lang === 'zh' ? item.label_zh : item.label_en || item.label_zh) ?? [];

  return <ContactsDialog title={t(initial ? 'rendererNext.workspaceSetup.edit' : selection ? 'ws.from_template' : 'ws.create_space')}
    closeLabel={t('common.close')} busy={busy}
    initialFocus="[data-bot-workspace-name]"
    onClose={() => { if (!writing.current) onClose(); }}
    footer={<>
      <WorkspaceAction label={t('common.cancel')} disabled={busy} marker="cancel-setup" onClick={onClose} />
      <WorkspaceAction label={primaryLabel} role="primary" marker="save-space" disabled={busy || !canSubmit}
        onClick={() => form.current?.requestSubmit()} />
    </>}>
    <form className="bot-workspace-form" ref={form} onSubmit={event => void save(event)}>
      <fieldset className="workspace-setup-fields" disabled={busy || Boolean(saved.current)}>
        <WorkspaceConfiguration initial={initial} seed={seed} roleIds={roles} onRolesChange={next => { setRoles(next); setError(''); }}
          fixedCapabilities={Boolean(hub)} resourcesRevision={revision} t={t} />
        {fillLabels.length > 0 && <p className="section-empty">{t('ws.hub_fill_left', undefined, { count: fillLabels.length })}{fillLabels.join(' · ')}</p>}
        {hubRisk.length > 0 && <div role="status">
          <p>{t('ws.hub_risk', undefined, { count: hubRisk.length })}</p>
          <ul>{hubRisk.map((risk, index) => <li key={index}><q>{risk.text}</q></li>)}</ul>
        </div>}
        {needsReview && <section data-workspace-dependencies aria-label={t('ws.ability_config')}>
          <h3>{t('ws.ability_config')}</h3>
          {!resolution && !checkError && <p role="status">{t('common.loading')}</p>}
          {checkError && <div role="alert">{checkError}
            <WorkspaceAction label={t('rendererNext.retry')} marker="retry-dependencies" onClick={() => setRevision(value => value + 1)} />
          </div>}
          {resolution && <ul className="bot-workspace-members workspace-dependency-list">
            {resolution.items.map(item => <li key={refKey(item.ref)} data-dependency-state={item.state}>
              <span>{dependencyName(item.ref)}{item.via && <small> · {dependencyName(item.via)}</small>}</span>
              <span>{dependencyText(t, item)}</span>
            </li>)}
            {resolution.connectors.map(item => {
              const entry = setup.entries.find(entry => entry.id === item.connector_type);
              return <li key={item.connector_type}>
                <span className="bot-workspace-member-name">{entry?.display_name ?? item.connector_type}</span>
                {entry && item.state !== 'ready' ? setup.connectButton(entry, undefined, item.state === 'disabled')
                  : <span>{t(item.state === 'ready' ? 'templates.installed' : 'templates.ref_unavailable')}</span>}
              </li>;
            })}
          </ul>}
          {setup.feedback}
          {unreadyConnectors.length > 0 && <p role="alert">{t('ws.hub_connector_needed')}</p>}
          {blocked.length > 0 && <p role="alert">{t('templates.unavailable_blocked')}</p>}
          {hub && blocked.length > 0 && blocked.every(droppable) && <WorkspaceAction label={t('templates.create_without')}
            marker="drop-dependencies" onClick={() => setConfirmation('drop')} />}
          {resolution && (blocked.length > 0 || unreadyConnectors.length > 0) && <WorkspaceAction
            label={t('rendererNext.refresh')} marker="refresh-dependencies" onClick={() => { setup.reload(); setRevision(value => value + 1); }} />}
        </section>}
      </fieldset>
      {progress && <p role="status">{progress}</p>}
      {error && <p className="plugin-install-error" role="alert">{error}</p>}
    </form>
    {confirmation && <SettingsConfirm t={t} title={confirmation === 'drop'
      ? t('templates.unavailable_title') : t('templates.install_title', undefined, { count: pending.length })}
      description={confirmation === 'drop'
        ? t('templates.unavailable_desc', undefined, { what: t('ws.what_space') })
        : t('templates.install_desc', undefined, { what: t('ws.what_space') })}
      action={confirmation === 'drop' ? t('templates.create_without') : primaryLabel}
      onClose={() => setConfirmation(undefined)} onConfirm={confirm} />}
  </ContactsDialog>;
}
