import { useEffect, useRef, useState } from 'react';
import {
  listHubWorkspaceTemplates, listWorkspaceScenarios, readHubWorkspaceTemplate, type WorkspaceTemplateSelection,
} from '../api/workspaceTemplates';
import type { useI18n } from '../i18n';
import { ContactsDialog } from './ContactsDialog';
import { WorkspaceAction } from './WorkspaceConfiguration';
import './bot-workspace-dialog.css';

type T = ReturnType<typeof useI18n>['t'];

export function workspaceTemplateError(t: T, cause: unknown): string {
  const code = cause instanceof Error ? cause.message : String(cause);
  const keys: Record<string, string> = {
    signed_out: 'ws.hub_login_hint', offline: 'ws.hub_offline', forbidden: 'ws.hub_forbidden',
    not_found: 'ws.hub_tpl_gone', disabled: 'ws.hub_tpl_gone', invalid_template: 'ws.hub_tpl_invalid',
    server_error: 'ws.hub_unavailable', client_too_old: 'ws.hub_tpl_client_too_old', content_too_long: 'ws.hub_tpl_invalid',
    install_not_found: 'templates.install_not_found', refs_not_ready: 'rendererNext.workspaceSetup.templateResourcesUnavailable',
    workspace_template_resources_unavailable: 'rendererNext.workspaceSetup.templateResourcesUnavailable',
    connectors_not_ready: 'ws.hub_connector_needed',
    project_dir_not_found: 'ws.project_dir_err_not_found', project_dir_not_directory: 'ws.project_dir_err_not_dir',
    project_dir_unsafe: 'ws.project_dir_err_unsafe', invalid_project_dir: 'ws.project_dir_err_invalid',
  };
  return keys[code] ? t(keys[code]) : code;
}

export function WorkspaceTemplatePicker({ t, accountGeneration, onChoose, onClose }: {
  t: T; accountGeneration: { current: number }; onChoose: (selection: WorkspaceTemplateSelection) => void; onClose: () => void;
}) {
  const [scenarios, setScenarios] = useState<Awaited<ReturnType<typeof listWorkspaceScenarios>>>([]);
  const [hub, setHub] = useState<Awaited<ReturnType<typeof listHubWorkspaceTemplates>>>();
  const [localState, setLocalState] = useState<'loading' | 'ready' | 'error'>('loading');
  const [hubState, setHubState] = useState<'loading' | 'ready' | 'error'>('loading');
  const [selection, setSelection] = useState('');
  const [error, setError] = useState('');
  const [revision, setRevision] = useState(0);
  const request = useRef(0);
  const mounted = useRef(false);

  useEffect(() => {
    mounted.current = true;
    const serial = ++request.current;
    const account = accountGeneration.current;
    const current = () => serial === request.current && account === accountGeneration.current;
    setLocalState('loading');
    setHubState('loading');
    void listWorkspaceScenarios().then(rows => {
      if (current()) { setScenarios(rows); setLocalState('ready'); }
    }, () => { if (current()) setLocalState('error'); });
    void listHubWorkspaceTemplates().then(result => {
      if (current()) { setHub(result); setHubState('ready'); }
    }, () => { if (current()) setHubState('error'); });
    return () => { mounted.current = false; request.current += 1; };
  }, [accountGeneration, revision]);

  async function chooseHub(templateId: string) {
    if (selection) return;
    const account = accountGeneration.current;
    const current = () => mounted.current && account === accountGeneration.current;
    setSelection(templateId);
    setError('');
    try {
      const detail = await readHubWorkspaceTemplate(templateId);
      if (current()) onChoose(detail);
    } catch (cause) {
      if (current()) setError(workspaceTemplateError(t, cause));
    } finally {
      if (current()) setSelection('');
    }
  }

  const hubNotice = hub?.signed_out ? t('ws.hub_login_hint')
    : hub?.error ? workspaceTemplateError(t, hub.error) : '';
  return <ContactsDialog title={t('ws.from_template')} initialFocus="[data-workspace-action='close-templates']"
    onClose={onClose} footer={<WorkspaceAction label={t('common.cancel')} marker="close-templates" onClick={onClose} />}>
    <div className="workspace-template-picker">
      {(localState === 'loading' || hubState === 'loading') && <p role="status">{t('common.loading')}</p>}
      {scenarios.map(scenario => <article className="workspace-template-card" key={scenario.scenarioId}>
        <h3>{t(scenario.nameKey, scenario.name)}</h3>
        <p>{t(scenario.descriptionKey, scenario.description)}</p>
        <WorkspaceAction label={t('ws.use_scene')} marker={'scenario-' + scenario.scenarioId} disabled={Boolean(selection)}
          onClick={() => onChoose({ kind: 'scenario', scenario })} />
      </article>)}
      {hub?.items.map(item => <article className="workspace-template-card" key={item.template_id}>
        <h3>{item.name}</h3>
        <p>{item.summary}</p>
        {!item.creatable && <p className="section-empty">{workspaceTemplateError(t, item.blocked_reason ?? 'invalid_template')}</p>}
        <WorkspaceAction label={t(selection === item.template_id ? 'common.loading' : 'ws.use_template')}
          marker={'hub-template-' + item.template_id} disabled={!item.creatable || Boolean(selection)}
          onClick={() => void chooseHub(item.template_id)} />
      </article>)}
    </div>
    {(localState === 'error' || hubState === 'error' || hub?.error) && <div role="alert">
      <p>{hubNotice || t('rendererNext.workspaceSetup.catalogFailed')}</p>
      <WorkspaceAction label={t('rendererNext.retry')} marker="retry-template-picker"
        onClick={() => setRevision(value => value + 1)} disabled={Boolean(selection)} />
    </div>}
    {hub?.signed_out && <p className="section-empty">{hubNotice}</p>}
    {error && <p role="alert">{error}</p>}
  </ContactsDialog>;
}
