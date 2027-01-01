import { useCallback, useEffect, useId, useRef, useState, type FormEvent } from 'react';
import {
  addBotWorkspaceMember, createBotWorkspaceMember, linkBotWorkspace,
  listBotWorkspaces, readBotCollaborators, type WorkspaceMemberCandidate,
} from '../api/botWorkspaces';
import type { AgentSummary } from '../api/agents';
import { Avatar } from './Avatar';
import type { Bot } from '../api/directory';
import { createWorkspace, type SpaceItem } from '../api/spaces';
import { useCreationRequest } from './useCreationRequest';
import type { useI18n } from '../i18n';
import { ContactsDialog } from './ContactsDialog';
import { readWorkspaceConfiguration, WorkspaceConfiguration } from './WorkspaceConfiguration';
import { chatCreationDraft, type ChatCreationDraft } from '../../../shared/chat-creation-draft';
import { Button } from './SharedFormControls';
import './bot-workspace-dialog.css';

type T = ReturnType<typeof useI18n>['t'];
type WorkspaceMode = 'create' | 'link';
type TeamMode = 'internal' | 'new' | 'external';
type FormState = 'loading' | 'ready' | 'error';
type Saved = { spaceId: string; newAssistantId?: string };

export type BotWorkspaceAction =
  | { kind: 'space'; assistant: Pick<Bot, 'agent_id' | 'name'>; draft?: ChatCreationDraft }
  | { kind: 'team'; assistant: Bot; space: SpaceItem };

interface DialogProps {
  agents: ReadonlyMap<string, AgentSummary>;
  catalogLoaded: boolean;
  action: BotWorkspaceAction;
  t: T;
  spaces: SpaceItem[];
  accountGeneration: { current: number };
  onClose: () => void;
  onChanged: (spaceId: string, newAssistantId?: string) => Promise<void> | void;
}

function errorText(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

function reviewedDraft(action: BotWorkspaceAction): ChatCreationDraft | undefined {
  if (action.kind !== 'space' || action.draft?.kind !== 'workspace') return undefined;
  const parsed = chatCreationDraft.safeParse(action.draft);
  return parsed.success ? parsed.data : undefined;
}

function workspaceActionKey(action: BotWorkspaceAction) {
  if (action.kind === 'team') return JSON.stringify(['team', action.assistant.agent_id, action.space.space_id]);
  const draft = reviewedDraft(action);
  return JSON.stringify(['space', action.assistant.agent_id, draft?.name ?? '', draft?.description ?? '', draft?.instructions ?? '']);
}

export function BotWorkspaceDialog(props: DialogProps) {
  return <BotWorkspaceDialogBody key={workspaceActionKey(props.action)} {...props} />;
}

function BotWorkspaceDialogBody(props: DialogProps) {
  const { action, t, spaces, accountGeneration, onClose, onChanged } = props;
  const assistantId = action.assistant.agent_id;
  const teamSpace = action.kind === 'team' ? action.space : null;
  const spaceId = teamSpace?.space_id;
  const formId = useId();
  const [mode, setMode] = useState<WorkspaceMode>('create');
  const [teamMode, setTeamMode] = useState<TeamMode>('internal');
  const draft = reviewedDraft(action);
  const [name, setName] = useState(draft?.name ?? '');
  const [selection, setSelection] = useState('');
  const [retryAgentId, setRetryAgentId] = useState<string>();
  const [saved, setSaved] = useState<Saved | null>(null);
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState('');
  const [error, setError] = useState('');
  const [savedIds, setSavedIds] = useState<string[]>([]);
  const [loaded, setLoaded] = useState<FormState>('loading');
  const [linked, setLinked] = useState<string[]>([]);
  const [candidates, setCandidates] = useState<WorkspaceMemberCandidate[]>([]);
  const request = useRef(0);
  const mounted = useRef(false);
  const writing = useRef(false);
  const creationRequest = useCreationRequest();

  const load = useCallback(async () => {
    const serial = ++request.current;
    const account = accountGeneration.current;
    const current = () => mounted.current && serial === request.current && account === accountGeneration.current;
    setLoaded('loading');
    try {
      if (spaceId) {
        const rows = await readBotCollaborators(assistantId, spaceId);
        if (current()) setCandidates(rows);
      } else {
        const rows = await listBotWorkspaces(assistantId);
        if (current()) setLinked(rows.map(row => row.space_id));
      }
      if (current()) setLoaded('ready');
    } catch (cause) {
      if (current()) {
        setLoaded('error');
        setError(errorText(cause));
      }
    }
  }, [accountGeneration, assistantId, spaceId]);

  useEffect(() => {
    mounted.current = true;
    void load();
    return () => { mounted.current = false; request.current += 1; };
  }, [load]);

  const linkable = spaces.filter(space => !linked.includes(space.space_id));
  const members = candidates.filter(candidate => candidate.agentId !== assistantId
    && (savedIds.includes(candidate.agentId) || !candidate.reasons.includes('outside_space')));
  const memberIds = new Set([...savedIds, ...members.map(member => member.agentId)]);
  const choices = candidates.filter(candidate => candidate.agentId !== assistantId && !memberIds.has(candidate.agentId)
    && candidate.workspaceAssociable && candidate.kind === (teamMode === 'external' ? 'external' : 'native'));
  const selectionAvailable = spaceId
    ? choices.some(candidate => candidate.agentId === selection)
    : linkable.some(space => space.space_id === selection);
  const valid = saved || (spaceId
    ? (teamMode === 'new' ? Boolean(retryAgentId || name.trim()) : loaded === 'ready' && selectionAvailable)
    : (mode === 'create' ? Boolean(name.trim()) : loaded === 'ready' && selectionAvailable));

  function clearSelection() {
    setName('');
    setSelection('');
    setRetryAgentId(undefined);
    setProgress('');
    setError('');
  }

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!valid || writing.current) return;
    const account = accountGeneration.current;
    const current = () => mounted.current && account === accountGeneration.current;
    writing.current = true;
    setBusy(true);
    setError('');
    let receipt = saved;
    try {
      if (!receipt) {
        if (!spaceId) {
          const input = mode === 'create' ? readWorkspaceConfiguration(event.currentTarget, assistantId) : null;
          const space = input
            ? await createWorkspace({ ...input, requestId: creationRequest(input) })
            : (await linkBotWorkspace(assistantId, selection)).space;
          receipt = { spaceId: space.space_id };
        } else if (teamMode === 'new') {
          const requestId = creationRequest([assistantId, spaceId, name.trim()]);
          const result = await createBotWorkspaceMember(assistantId, spaceId, name.trim(), requestId);
          if (!current()) return;
          if (!('space' in result)) {
            setRetryAgentId(result.agentId);
            setError(t('rendererNext.botWorkspace.memberIncomplete', '助手已创建。点击重试完成空间关联。'));
            return;
          }
          setSavedIds(ids => [...ids, result.agentId]);
          receipt = { spaceId, newAssistantId: result.agentId };
        } else {
          const result = await addBotWorkspaceMember(assistantId, spaceId, selection);
          if (!current()) return;
          setSavedIds(ids => [...ids, result.agentId]);
          receipt = { spaceId };
        }
        if (!current()) return;
        setSaved(receipt);
      }
      await onChanged(receipt.spaceId, receipt.newAssistantId);
      if (!current()) return;
      if (!spaceId) {
        onClose();
        return;
      }
      setSaved(null);
      clearSelection();
      await load();
      if (current()) setProgress(t('rendererNext.botWorkspace.memberAdded', '已加入该工作空间。'));
    } catch (cause) {
      if (current()) setError(receipt
        ? t('rendererNext.botWorkspace.refreshFailed', '变更已保存。点击重试刷新工作台。')
        : errorText(cause) === 'workspace_template_resources_unavailable'
          ? t('rendererNext.workspaceSetup.templateResourcesUnavailable')
          : errorText(cause));
    } finally {
      writing.current = false;
      if (current()) setBusy(false);
    }
  }

  const locked = busy || Boolean(saved);
  const title = teamSpace
    ? t('rendererNext.botWorkspace.team', '协作助手')
    : t('rendererNext.botWorkspace.addSpace', '添加工作空间');
  const description = teamSpace
    ? t('rendererNext.botWorkspace.teamScope', '{space} · {assistant}', {
      space: teamSpace.name, assistant: action.assistant.name,
    })
    : action.assistant.name;

  return (
    <ContactsDialog title={title} description={description}
      closeLabel={t('common.close')} busy={busy}
      initialFocus={teamSpace ? '[data-bot-team-mode]' : '[data-bot-workspace-mode]'}
      onClose={() => { if (!writing.current) onClose(); }}
      footer={<>
        <Button label={teamSpace ? t('common.done', '完成') : t('common.cancel', '取消')} disabled={busy}
          attrs={{ 'data-bot-workspace-cancel': '' }} onClick={onClose} />
        <Button role="primary" submitForm={formId} disabled={!valid || busy}
          attrs={teamSpace ? { 'data-bot-team-confirm': '' } : { 'data-bot-workspace-confirm': '' }}
          label={busy ? t('rendererNext.botWorkspace.saving', '正在保存…')
            : saved || retryAgentId ? t('rendererNext.retry', '重试')
              : teamSpace ? t('rendererNext.botWorkspace.addMember', '添加协作助手')
                : t('rendererNext.botWorkspace.addAndOpen', '添加并打开')} />
      </>}>
      <form id={formId} className="bot-workspace-form" onSubmit={event => void save(event)}
        onInput={event => {
          if (event.target instanceof HTMLInputElement && event.target.matches('[data-bot-workspace-name]')) {
            setName(event.target.value); setError('');
          }
        }}>
        {teamSpace ? <>
          {(members.length > 0 || savedIds.length > 0) && (
            <ul className="bot-workspace-members" aria-label={t('rendererNext.botWorkspace.currentMembers', '当前空间协作助手')}>
              {[...memberIds].map(id => {
                const member = candidates.find(candidate => candidate.agentId === id);
                return <li key={id} data-bot-team-member={id}>
                  <Avatar identity={props.agents.get(id) ?? { agent_id: id }} size={28} catalogLoaded={props.catalogLoaded} />
                  <span className="bot-workspace-member-name">{member?.name ?? id}</span>
                  {member && !member.selectable && <span className="plugin-status">
                    {member.kind === 'external'
                      ? t('rendererNext.botWorkspace.externalDispatchLimit', '此空间不可直接派发')
                      : t('rendererNext.botWorkspace.memberUnavailable', '暂不可用')}
                  </span>}
                </li>;
              })}
            </ul>
          )}
          <label>
            {t('rendererNext.botWorkspace.memberSource', '助手来源')}
            <select data-bot-team-mode value={teamMode} disabled={locked || Boolean(retryAgentId)}
              onChange={event => { setTeamMode(event.target.value as TeamMode); clearSelection(); }}>
              <option value="internal">{t('rendererNext.botWorkspace.existingMember', '选择已有助手')}</option>
              <option value="new">{t('rendererNext.botWorkspace.newMember', '新建助手')}</option>
              <option value="external">{t('rendererNext.botWorkspace.externalMembers', '已接入的外部智能体')}</option>
            </select>
          </label>
          {teamMode === 'new' ? <label>
            {t('rendererNext.botWorkspace.memberName', '助手名称')}
            <input data-bot-team-name value={name} maxLength={40} disabled={locked || Boolean(retryAgentId)}
              onChange={event => { setName(event.target.value); setError(''); }} />
          </label> : <label>
            {teamMode === 'external' ? t('rendererNext.botWorkspace.externalMember', '外部智能体')
              : t('rendererNext.botWorkspace.internalMember', '内部助手')}
            <select data-bot-team-agent value={selectionAvailable ? selection : ''} disabled={locked || loaded !== 'ready'}
              onChange={event => { setSelection(event.target.value); setError(''); setProgress(''); }}>
              <option value="">{choices.length > 0 ? t('rendererNext.botWorkspace.selectMember', '选择要添加的助手')
                : t('rendererNext.botWorkspace.noMemberOptions', '暂无可添加的助手')}</option>
              {choices.map(candidate => <option key={candidate.agentId} value={candidate.agentId}>{candidate.name}</option>)}
            </select>
          </label>}
          {teamMode === 'external' && <p className="section-empty">
            {t('rendererNext.botWorkspace.externalHint', 'P3394 或本地 CLI 需先完成登记。已登记智能体可加入空间，限定工作区的会话仍受派发权限限制。')}
          </p>}
        </> : <>
          <label>
            {t('rendererNext.botWorkspace.addMode', '添加方式')}
            <select data-bot-workspace-mode value={mode} disabled={locked}
              onChange={event => { setMode(event.target.value as WorkspaceMode); clearSelection();
                if (event.target.value === 'create' && draft) setName(draft.name); }}>
              <option value="create">{t('rendererNext.botWorkspace.create', '新建空间')}</option>
              <option value="link">{t('rendererNext.botWorkspace.link', '关联已有空间')}</option>
            </select>
          </label>
          {mode === 'create' ? <fieldset disabled={locked} className="workspace-setup-fields">
            <WorkspaceConfiguration ownerId={assistantId} t={t} seed={draft && {
              name: draft.name, sustained_outcome: draft.description, instructions: draft.instructions,
            }} />
          </fieldset> : <label>
            {t('rendererNext.botWorkspace.existingSpace', '已有空间')}
            <select data-bot-workspace-link value={selectionAvailable ? selection : ''} disabled={locked || loaded !== 'ready'}
              onChange={event => { setSelection(event.target.value); setError(''); }}>
              <option value="">{linkable.length > 0 ? t('rendererNext.botWorkspace.selectSpace', '选择要关联的空间')
                : t('rendererNext.botWorkspace.noSpaceOptions', '暂无可关联的空间')}</option>
              {linkable.map(space => <option key={space.space_id} value={space.space_id}>{space.name}</option>)}
            </select>
          </label>}
        </>}
        {loaded === 'loading' && (teamSpace || mode === 'link') && <p className="section-empty" role="status">
          {t('rendererNext.botWorkspace.loading', '正在读取空间归属…')}
        </p>}
        {loaded === 'error' && (teamSpace || mode === 'link') && <button type="button" className="text-button"
          disabled={busy} onClick={() => { setError(''); void load(); }}>{t('rendererNext.retry', '重试')}</button>}
        {progress && <p className="section-empty" role="status">{progress}</p>}
        {error && <p className="plugin-install-error" role="alert">{error}</p>}
      </form>
    </ContactsDialog>
  );
}
