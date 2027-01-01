import { useEffect, useMemo, useRef, useState } from 'react';
import { startExternalAgent, type ExternalAgentsSnapshot } from '../api/externalAgents';
import {
  createRunCenterTask,
  type ManagedWorktree,
  type RunCenterAgentRegistry,
  type RunCenterTask,
} from '../api/runCenter';
import type { SpaceItem } from '../api/spaces';
import type { useI18n } from '../i18n';
import { Glyph } from './Icon';
import { ExecutorBadgeAvatar, TaskActorAvatar, type AgentIdentity } from './RunCenterAvatar';

type T = ReturnType<typeof useI18n>['t'];

export type LaunchpadDraft = {
  id: number;
  text: string;
  agentId?: string;
  spaceId?: string;
  worktreeName?: string;
};

type EnvChoice =
  | { kind: 'auto' }
  | { kind: 'space'; spaceId: string; label: string }
  | { kind: 'worktree'; worktreeName: string; branch: string };

type OpenMenu = 'agent' | 'env' | null;

const CLI_DISPLAY_NAMES: Record<string, string> = {
  claude: 'Claude Code',
  codex: 'Codex',
  opencode: 'OpenCode',
  openclaw: 'OpenClaw',
  hermes: 'Hermes',
  workbuddy: 'WorkBuddy',
  gemini: 'Gemini CLI',
};

function cliDisplayName(cli: string): string {
  return CLI_DISPLAY_NAMES[cli.toLowerCase()] || cli;
}

export function RunCenterLaunchpad({
  t,
  open,
  accountGeneration,
  agentMap,
  registry,
  external,
  spaces,
  worktrees,
  hasGitRepo,
  draft,
  onClose,
  onCreated,
  onRefreshFleet,
  onOpenWorktrees,
}: {
  t: T;
  open: boolean;
  accountGeneration: { current: number };
  agentMap: ReadonlyMap<string, AgentIdentity>;
  registry: RunCenterAgentRegistry | null;
  external: ExternalAgentsSnapshot | null;
  spaces: SpaceItem[];
  worktrees: ManagedWorktree[];
  hasGitRepo: boolean;
  draft: LaunchpadDraft | null;
  onClose: () => void;
  onCreated: (task: RunCenterTask, mode: 'start' | 'save') => void;
  onRefreshFleet: () => void;
  onOpenWorktrees: () => void;
}) {
  const [text, setText] = useState('');
  const [agentId, setAgentId] = useState('');
  const [env, setEnv] = useState<EnvChoice>({ kind: 'auto' });
  const [openMenu, setOpenMenu] = useState<OpenMenu>(null);
  const [busy, setBusy] = useState(false);
  const [startingCli, setStartingCli] = useState<string | null>(null);
  const [error, setError] = useState('');
  const modalRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);

  const builtinAgents = useMemo(
    () => (registry?.agents ?? []).filter(a => a.dispatchable && a.sourceKind !== 'p3394' && a.sourceKind !== 'p3394-gateway' && a.sourceKind !== 'local-cli'),
    [registry],
  );
  const externalDispatchable = useMemo(
    () => (registry?.agents ?? []).filter(a => a.dispatchable && (a.sourceKind === 'p3394' || a.sourceKind === 'p3394-gateway' || a.sourceKind === 'local-cli')),
    [registry],
  );
  const stoppedInstalledClis = useMemo(() => {
    const gateways = new Map((external?.gateways ?? []).map(g => [g.cli, g]));
    return (external?.entries ?? []).filter(entry => entry.available && !gateways.get(entry.type)?.running);
  }, [external]);

  const allDispatchable = useMemo(() => [...builtinAgents, ...externalDispatchable], [builtinAgents, externalDispatchable]);
  const selectedAgent = useMemo(
    () => allDispatchable.find(a => a.agentId === agentId) ?? null,
    [allDispatchable, agentId],
  );

  useEffect(() => {
    if (!draft) return;
    if (draft.text !== undefined) setText(draft.text);
    if (draft.agentId !== undefined) setAgentId(draft.agentId);
    if (draft.worktreeName) {
      const wt = worktrees.find(item => item.name === draft.worktreeName);
      setEnv({ kind: 'worktree', worktreeName: draft.worktreeName, branch: wt?.branch || draft.worktreeName });
    } else if (draft.spaceId) {
      const sp = spaces.find(item => item.space_id === draft.spaceId);
      setEnv({ kind: 'space', spaceId: draft.spaceId, label: sp?.name || draft.spaceId });
    }
    setError('');
  }, [draft, spaces, worktrees]);

  useEffect(() => {
    if (!open) {
      setOpenMenu(null);
      return;
    }
    requestAnimationFrame(() => {
      const el = inputRef.current;
      if (!el) return;
      el.focus();
      el.setSelectionRange(el.value.length, el.value.length);
    });
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || event.keyCode === 229) return;
      if (event.key === 'Escape') {
        if (openMenu) setOpenMenu(null);
        else onClose();
      }
    };
    const onDown = (event: PointerEvent) => {
      if (openMenu && !modalRef.current?.contains(event.target as Node)) setOpenMenu(null);
    };
    document.addEventListener('keydown', onKey);
    document.addEventListener('pointerdown', onDown);
    return () => {
      document.removeEventListener('keydown', onKey);
      document.removeEventListener('pointerdown', onDown);
    };
  }, [open, openMenu, onClose]);

  async function handleStartCli(cli: string) {
    setStartingCli(cli);
    setError('');
    try {
      const gw = await startExternalAgent(cli);
      onRefreshFleet();
      if (gw.agent_id) setAgentId(gw.agent_id);
      setOpenMenu(null);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : t('rendererNext.runCenter.startCliFailed'));
    } finally {
      setStartingCli(null);
    }
  }

  async function submit(mode: 'start' | 'save') {
    const prompt = text.trim();
    if (!prompt || busy) return;
    const account = accountGeneration.current;
    setBusy(true);
    setError('');
    setOpenMenu(null);
    try {
      const options = {
        ...(agentId ? { agentId } : {}),
        ...(env.kind === 'space' ? { spaceId: env.spaceId } : {}),
        ...(env.kind === 'worktree' ? { worktreeName: env.worktreeName } : {}),
      };
      const created = await createRunCenterTask(mode, `req-rc-${crypto.randomUUID()}`, prompt, options);
      if (account !== accountGeneration.current) return;
      setText('');
      onCreated(created, mode);
      onClose();
    } catch (cause) {
      if (account === accountGeneration.current) {
        setError(cause instanceof Error ? cause.message : t('rendererNext.runCenter.createFailed'));
      }
    } finally {
      if (account === accountGeneration.current) setBusy(false);
    }
  }

  if (!open) return null;

  const showEnvPicker = spaces.length > 0 || worktrees.length > 0 || hasGitRepo;

  return (
    <div
      className="rc-modal-backdrop"
      role="presentation"
      onClick={event => { if (event.target === event.currentTarget) onClose(); }}
    >
      <div
        ref={modalRef}
        className="rc-cmd-modal"
        role="dialog"
        aria-modal="true"
        aria-label={t('rendererNext.runCenter.launchpadLabel')}
        data-run-center-launchpad
      >
        <div className="rc-cmd-head">
          <span className="rc-cmd-title">
            <Glyph name="sparkles" className="ui-icon" />
            <span>{t('rendererNext.runCenter.launchpadLabel')}</span>
          </span>
          <button type="button" className="rc-icon-x" aria-label={t('common.close')} onClick={onClose}>
            <Glyph name="x" className="ui-icon" />
          </button>
        </div>

        <textarea
          ref={inputRef}
          className="rc-cmd-textarea"
          rows={3}
          value={text}
          disabled={busy}
          placeholder={t('rendererNext.runCenter.composerPlaceholder')}
          aria-label={t('rendererNext.runCenter.launchpadLabel')}
          data-run-center-launch-input
          onChange={event => { setText(event.target.value); if (error) setError(''); }}
          onKeyDown={event => {
            if (event.nativeEvent.isComposing || event.keyCode === 229) return;
            if (event.key === 'Enter' && (event.metaKey || event.ctrlKey || !event.shiftKey)) {
              event.preventDefault();
              void submit('start');
            }
          }}
        />

        {error && (
          <div className="rc-cmd-error" role="alert">
            <Glyph name="warning" className="ui-icon" />
            <span>{error}</span>
          </div>
        )}

        <div className="rc-cmd-foot">
          <div className="rc-cmd-picks">
            <div className="rc-menu-anchor">
              <button
                type="button"
                className={`rc-pick-btn${selectedAgent ? ' is-set' : ''}`}
                aria-expanded={openMenu === 'agent'}
                data-run-center-pick-agent
                onClick={() => setOpenMenu(prev => prev === 'agent' ? null : 'agent')}
              >
                {selectedAgent ? (
                  selectedAgent.sourceKind === 'p3394' || selectedAgent.sourceKind === 'local-cli' ? (
                    <ExecutorBadgeAvatar cli={selectedAgent.runtimeKind.replace(/^(?:cli|p3394-gateway):/i, '')} name={selectedAgent.displayName} size={16} />
                  ) : (
                    <TaskActorAvatar agentId={selectedAgent.agentId} runtimeKind={selectedAgent.runtimeKind} agentMap={agentMap} size={16} />
                  )
                ) : (
                  <Glyph name="cpu" className="ui-icon" />
                )}
                <span>{selectedAgent?.displayName || t('rendererNext.runCenter.defaultAssistant')}</span>
                <Glyph name="chevron-down" className="ui-icon rc-caret" />
              </button>

              {openMenu === 'agent' && (
                <div className="rc-popover rc-popover--agents" role="menu" data-rc-agent-menu="primary">
                  <button
                    type="button"
                    role="menuitemradio"
                    aria-checked={!agentId}
                    className={`rc-menu-item${!agentId ? ' is-selected' : ''}`}
                    onClick={() => { setAgentId(''); setOpenMenu(null); }}
                  >
                    <span className="rc-menu-icon"><Glyph name="sparkles" className="ui-icon" /></span>
                    <span className="rc-menu-copy">
                      <strong>{t('rendererNext.runCenter.defaultAssistant')}</strong>
                      <small>{t('rendererNext.runCenter.autoAssign')}</small>
                    </span>
                    {!agentId && <Glyph name="check" className="ui-icon rc-menu-check" />}
                  </button>

                  {builtinAgents.length > 0 && (
                    <div className="rc-menu-group">
                      <div className="rc-menu-heading">{t('rendererNext.session.assistants')}</div>
                      {builtinAgents.map(agent => {
                        const selected = agentId === agent.agentId;
                        return (
                          <button
                            key={agent.agentId}
                            type="button"
                            role="menuitemradio"
                            aria-checked={selected}
                            className={`rc-menu-item${selected ? ' is-selected' : ''}`}
                            onClick={() => { setAgentId(agent.agentId); setOpenMenu(null); }}
                          >
                            <TaskActorAvatar agentId={agent.agentId} runtimeKind={agent.runtimeKind} agentMap={agentMap} size={22} />
                            <span className="rc-menu-copy">
                              <strong>{agent.displayName}</strong>
                              {agent.currentTaskId && <small>{t('rendererNext.runCenter.agentBusy')}</small>}
                            </span>
                            {selected && <Glyph name="check" className="ui-icon rc-menu-check" />}
                          </button>
                        );
                      })}
                    </div>
                  )}

                  {(externalDispatchable.length > 0 || stoppedInstalledClis.length > 0) && (
                    <div className="rc-menu-group">
                      <div className="rc-menu-heading">{t('rendererNext.runCenter.cliEngine')}</div>
                      {externalDispatchable.map(agent => {
                        const selected = agentId === agent.agentId;
                        return (
                          <button
                            key={agent.agentId}
                            type="button"
                            role="menuitemradio"
                            aria-checked={selected}
                            className={`rc-menu-item${selected ? ' is-selected' : ''}`}
                            onClick={() => { setAgentId(agent.agentId); setOpenMenu(null); }}
                          >
                            <ExecutorBadgeAvatar cli={agent.runtimeKind.replace(/^(?:cli|p3394-gateway):/i, '')} name={agent.displayName} size={22} />
                            <span className="rc-menu-copy">
                              <strong>{agent.displayName}</strong>
                              <small>{t('rendererNext.runCenter.isReady')}</small>
                            </span>
                            {selected && <Glyph name="check" className="ui-icon rc-menu-check" />}
                          </button>
                        );
                      })}
                      {stoppedInstalledClis.map(entry => (
                        <div key={entry.type} className="rc-menu-item rc-menu-item--static">
                          <ExecutorBadgeAvatar cli={entry.type} name={entry.type} size={22} />
                          <span className="rc-menu-copy">
                            <strong>{cliDisplayName(entry.type)}</strong>
                            <small>{t('rendererNext.runCenter.notStartedCli')}</small>
                          </span>
                          <button
                            type="button"
                            className="rc-mini-cta"
                            disabled={startingCli === entry.type}
                            onClick={() => void handleStartCli(entry.type)}
                          >
                            {startingCli === entry.type ? t('rendererNext.runCenter.starting') : t('rendererNext.runCenter.start')}
                          </button>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              )}
            </div>

            {showEnvPicker && (
              <div className="rc-menu-anchor">
                <button
                  type="button"
                  className={`rc-pick-btn${env.kind !== 'auto' ? ' is-set' : ''}`}
                  aria-expanded={openMenu === 'env'}
                  data-run-center-pick-env
                  onClick={() => setOpenMenu(prev => prev === 'env' ? null : 'env')}
                >
                  <Glyph name={env.kind === 'worktree' ? 'git-branch' : 'folder'} className="ui-icon" />
                  <span>
                    {env.kind === 'worktree' ? env.branch : env.kind === 'space' ? env.label : t('rendererNext.runCenter.anyScope')}
                  </span>
                  <Glyph name="chevron-down" className="ui-icon rc-caret" />
                </button>

                {openMenu === 'env' && (
                  <div className="rc-popover rc-popover--env" role="menu" data-rc-env-menu>
                    <button
                      type="button"
                      role="menuitemradio"
                      aria-checked={env.kind === 'auto'}
                      className={`rc-menu-item${env.kind === 'auto' ? ' is-selected' : ''}`}
                      onClick={() => { setEnv({ kind: 'auto' }); setOpenMenu(null); }}
                    >
                      <span className="rc-menu-icon"><Glyph name="folder" className="ui-icon" /></span>
                      <span className="rc-menu-copy">
                        <strong>{t('rendererNext.runCenter.anyScope')}</strong>
                        <small>{t('rendererNext.runCenter.autoDirectory')}</small>
                      </span>
                      {env.kind === 'auto' && <Glyph name="check" className="ui-icon rc-menu-check" />}
                    </button>

                    {spaces.length > 0 && (
                      <div className="rc-menu-group">
                        <div className="rc-menu-heading">{t('run_center.create_space_label')}</div>
                        {spaces.map(space => {
                          const selected = env.kind === 'space' && env.spaceId === space.space_id;
                          return (
                            <button
                              key={space.space_id}
                              type="button"
                              role="menuitemradio"
                              aria-checked={selected}
                              className={`rc-menu-item${selected ? ' is-selected' : ''}`}
                              onClick={() => { setEnv({ kind: 'space', spaceId: space.space_id, label: space.name }); setOpenMenu(null); }}
                            >
                              <span className="rc-menu-icon"><Glyph name="space" className="ui-icon" /></span>
                              <span className="rc-menu-copy">
                                <strong>{space.name}</strong>
                                {space.description && <small>{space.description}</small>}
                              </span>
                              {selected && <Glyph name="check" className="ui-icon rc-menu-check" />}
                            </button>
                          );
                        })}
                      </div>
                    )}

                    {(worktrees.length > 0 || hasGitRepo) && (
                      <div className="rc-menu-group">
                        <div className="rc-menu-heading">{t('rendererNext.runCenter.isolatedBranches')}</div>
                        {worktrees.map(wt => {
                          const selected = env.kind === 'worktree' && env.worktreeName === wt.name;
                          return (
                            <button
                              key={wt.path}
                              type="button"
                              role="menuitemradio"
                              aria-checked={selected}
                              className={`rc-menu-item${selected ? ' is-selected' : ''}`}
                              onClick={() => { setEnv({ kind: 'worktree', worktreeName: wt.name, branch: wt.branch }); setOpenMenu(null); }}
                            >
                              <span className="rc-menu-icon"><Glyph name="git-branch" className="ui-icon" /></span>
                              <span className="rc-menu-copy">
                                <strong>{wt.branch}</strong>
                                <small>{wt.dirty ? t('rendererNext.runCenter.uncommitted') : t('rendererNext.runCenter.cleanBranch')}</small>
                              </span>
                              {selected && <Glyph name="check" className="ui-icon rc-menu-check" />}
                            </button>
                          );
                        })}
                        <button
                          type="button"
                          className="rc-menu-item"
                          onClick={() => { setOpenMenu(null); onClose(); onOpenWorktrees(); }}
                        >
                          <span className="rc-menu-icon"><Glyph name="plus" className="ui-icon" /></span>
                          <span className="rc-menu-copy"><strong>{t('rendererNext.runCenter.manageBranches')}</strong></span>
                        </button>
                      </div>
                    )}
                  </div>
                )}
              </div>
            )}
          </div>

          <div className="rc-cmd-actions">
            <button
              type="button"
              className="rc-btn rc-btn--ghost"
              disabled={busy || !text.trim()}
              onClick={() => void submit('save')}
            >
              {t('rendererNext.runCenter.savePlan')}
            </button>
            <button
              type="button"
              className="rc-btn rc-btn--primary"
              disabled={busy || !text.trim()}
              data-run-center-launch-submit
              onClick={() => void submit('start')}
            >
              <Glyph name="arrow-up" className="ui-icon" />
              <span>{busy ? t('rendererNext.runCenter.starting') : t('rendererNext.runCenter.startNow')}</span>
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
