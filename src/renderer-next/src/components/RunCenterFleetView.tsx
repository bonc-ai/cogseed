import { useCallback, useMemo, useState } from 'react';
import {
  addRemoteAgentNode,
  editRemoteAgentNode,
  startExternalAgent,
  stopExternalAgent,
  testRemoteAgentNode,
  type ExternalAgentsSnapshot,
  type RemoteAgentNode,
} from '../api/externalAgents';
import {
  createRunCenterWorktree,
  removeRunCenterWorktree,
  type BoardTask,
  type RunCenterAgentRegistry,
  type WorktreeProjection,
} from '../api/runCenter';
import type { useI18n } from '../i18n';
import { Glyph } from './Icon';
import { ExecutorBadgeAvatar, TaskActorAvatar, type AgentIdentity } from './RunCenterAvatar';
import { taskStatusLabel, taskTone } from './RunCenterDetail';

type T = ReturnType<typeof useI18n>['t'];
export type FleetSectionFocus = 'fleet' | 'worktrees';

type RemoteForm = {
  id?: string;
  label: string;
  endpoint: string;
  token: string;
  expectedIdentity: string;
};

const CLI_DISPLAY_NAMES: Record<string, string> = {
  claude: 'Claude Code',
  codex: 'Codex CLI',
  opencode: 'OpenCode',
  openclaw: 'OpenClaw',
  hermes: 'Hermes',
  workbuddy: 'WorkBuddy',
  gemini: 'Gemini CLI',
};

function cliDisplayName(cli: string): string {
  return CLI_DISPLAY_NAMES[cli.toLowerCase()] || cli;
}

export function RunCenterFleetView({
  t,
  taskById,
  section,
  onSectionChange,
  registry,
  external,
  remoteNodes,
  worktreeProjection,
  worktreeError,
  agentMap,
  onRefresh,
  onOpenTask,
  onSelectAgent,
  onSelectWorktree,
}: {
  t: T;
  taskById: ReadonlyMap<string, BoardTask>;
  section: FleetSectionFocus;
  onSectionChange: (next: FleetSectionFocus) => void;
  registry: RunCenterAgentRegistry;
  external: ExternalAgentsSnapshot | null;
  remoteNodes: RemoteAgentNode[];
  worktreeProjection: WorktreeProjection | null;
  worktreeError: string;
  agentMap: ReadonlyMap<string, AgentIdentity>;
  onRefresh: () => Promise<void>;
  onOpenTask: (taskId: string) => void;
  onSelectAgent: (agentId: string) => void;
  onSelectWorktree: (worktreeName: string) => void;
}) {
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<{ tone: 'ok' | 'err'; text: string } | null>(null);
  const [showUninstalled, setShowUninstalled] = useState(false);
  const [remoteForm, setRemoteForm] = useState<RemoteForm | null>(null);
  const [showCreateWt, setShowCreateWt] = useState(false);
  const [branchName, setBranchName] = useState('');
  const [baseRef, setBaseRef] = useState('');

  const gatewaysByCli = useMemo(
    () => new Map((external?.gateways ?? []).map(g => [g.cli, g])),
    [external],
  );
  const installedClis = useMemo(() => (external?.entries ?? []).filter(e => e.available), [external]);
  const uninstalledClis = useMemo(() => (external?.entries ?? []).filter(e => !e.available), [external]);
  const builtinAgents = useMemo(
    () => registry.agents.filter(a => a.sourceKind !== 'p3394' && a.sourceKind !== 'p3394-gateway' && a.sourceKind !== 'local-cli'),
    [registry.agents],
  );

  const toggleCli = useCallback(async (cli: string, running: boolean) => {
    setBusyKey(`cli:${cli}`);
    setFeedback(null);
    try {
      if (running) await stopExternalAgent(cli);
      else await startExternalAgent(cli);
      await onRefresh();
      setFeedback({
        tone: 'ok',
        text: running
          ? t('rendererNext.runCenter.cliStopped', undefined, { cli: cliDisplayName(cli) })
          : t('rendererNext.runCenter.cliStarted', undefined, { cli: cliDisplayName(cli) }),
      });
    } catch (cause) {
      setFeedback({ tone: 'err', text: cause instanceof Error ? cause.message : String(cause) });
    } finally {
      setBusyKey(null);
    }
  }, [onRefresh, t]);

  async function saveRemoteNode() {
    if (!remoteForm) return;
    const label = remoteForm.label.trim();
    const endpoint = remoteForm.endpoint.trim();
    const token = remoteForm.token.trim();
    const expected = remoteForm.expectedIdentity.trim();
    if (!label || !endpoint || (!remoteForm.id && !token)) {
      setFeedback({ tone: 'err', text: t('rendererNext.runCenter.nodeRequired') });
      return;
    }
    setBusyKey('remote:save');
    setFeedback(null);
    try {
      const res = remoteForm.id
        ? await editRemoteAgentNode({
          id: remoteForm.id,
          label,
          endpoint,
          ...(token ? { token } : {}),
          ...(expected ? { expected_identity: expected } : {}),
        })
        : await addRemoteAgentNode({
          label,
          endpoint,
          token,
          ...(expected ? { expected_identity: expected } : {}),
        });
      if (!res.ok) {
        setFeedback({ tone: 'err', text: res.error.reason });
        return;
      }
      setRemoteForm(null);
      await onRefresh();
      setFeedback({ tone: 'ok', text: t('rendererNext.runCenter.nodeSaved') });
    } catch (cause) {
      setFeedback({ tone: 'err', text: cause instanceof Error ? cause.message : String(cause) });
    } finally {
      setBusyKey(null);
    }
  }

  async function probeRemote(node: RemoteAgentNode) {
    setBusyKey(`remote:${node.id}`);
    setFeedback(null);
    try {
      const res = await testRemoteAgentNode(node.id);
      setFeedback(res.ok
        ? { tone: 'ok', text: t('rendererNext.runCenter.nodeOnline', undefined, { node: node.label, peer: res.peer_agent_id }) }
        : { tone: 'err', text: `${node.label}: ${res.error.reason}` });
    } catch (cause) {
      setFeedback({ tone: 'err', text: cause instanceof Error ? cause.message : String(cause) });
    } finally {
      setBusyKey(null);
    }
  }

  async function handleCreateWorktree() {
    const branch = branchName.trim();
    if (!branch) return;
    setBusyKey('wt:create');
    setFeedback(null);
    try {
      const created = await createRunCenterWorktree(branch, baseRef.trim() || undefined);
      setBranchName('');
      setBaseRef('');
      setShowCreateWt(false);
      await onRefresh();
      setFeedback({ tone: 'ok', text: t('rendererNext.runCenter.createdBranch', undefined, { branch: created.branch }) });
    } catch (cause) {
      setFeedback({ tone: 'err', text: cause instanceof Error ? cause.message : String(cause) });
    } finally {
      setBusyKey(null);
    }
  }

  async function handleRemoveWorktree(wtPath: string, expectedBranch: string) {
    setBusyKey(`wt:${expectedBranch}`);
    setFeedback(null);
    try {
      await removeRunCenterWorktree(wtPath, expectedBranch);
      await onRefresh();
      setFeedback({ tone: 'ok', text: t('rendererNext.runCenter.removedBranch', undefined, { branch: expectedBranch }) });
    } catch (cause) {
      setFeedback({ tone: 'err', text: cause instanceof Error ? cause.message : String(cause) });
    } finally {
      setBusyKey(null);
    }
  }

  const worktrees = worktreeProjection?.worktrees ?? [];

  return (
    <div className="rc-subview" data-run-center-executors>
      <div className="rc-subview-bar">
        <div className="rc-seg" role="tablist">
          <button
            type="button"
            role="tab"
            aria-selected={section === 'fleet'}
            className={`rc-seg-btn${section === 'fleet' ? ' is-active' : ''}`}
            data-rc-drawer-tab="fleet"
            onClick={() => onSectionChange('fleet')}
          >
            <Glyph name="cpu" className="ui-icon" />
            <span>{t('rendererNext.runCenter.agentsEngines')}</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={section === 'worktrees'}
            className={`rc-seg-btn${section === 'worktrees' ? ' is-active' : ''}`}
            data-rc-drawer-tab="worktrees"
            onClick={() => onSectionChange('worktrees')}
          >
            <Glyph name="git-branch" className="ui-icon" />
            <span>{t('rendererNext.runCenter.branches')}</span>
            {worktrees.length > 0 && <em className="rc-seg-num">{worktrees.length}</em>}
          </button>
        </div>

        <button
          type="button"
          className="rc-btn rc-btn--secondary"
          disabled={busyKey !== null}
          onClick={() => void onRefresh()}
        >
          <Glyph name="refresh" className="ui-icon" />
          <span>{t('rendererNext.runCenter.detectAgain')}</span>
        </button>
      </div>

      {feedback && (
        <div className={`rc-callout ${feedback.tone === 'err' ? 'rc-callout--danger' : 'rc-callout--ok'}`} role="status">
          <Glyph name={feedback.tone === 'err' ? 'warning' : 'check-circle'} className="ui-icon" />
          <span>{feedback.text}</span>
          <button type="button" className="rc-icon-x" aria-label={t('rendererNext.runCenter.dismissNotice')} onClick={() => setFeedback(null)}>
            <Glyph name="x" className="ui-icon" />
          </button>
        </div>
      )}

      {section === 'fleet' ? (
        <div className="rc-grid-60-40">
          {/* Left 60%: Assistants + Local CLI Engines */}
          <div className="rc-col-stack">
            <section className="rc-sheet rc-card-pad">
              <div className="rc-card-head">
                <h3>{t('rendererNext.runCenter.myFleet')}</h3>
                <span className="rc-muted-note">{t('rendererNext.runCenter.assistantCount', undefined, { count: builtinAgents.length })}</span>
              </div>
              {builtinAgents.length === 0 ? (
                <p className="rc-muted-note">{t('rendererNext.runCenter.noPersonalAgents')}</p>
              ) : (
                <table className="rc-simple-table">
                  <thead>
                    <tr>
                      <th>{t('rendererNext.runCenter.agent')}</th>
                      <th>{t('rendererNext.runCenter.state')}</th>
                      <th>{t('rendererNext.runCenter.completedFailed')}</th>
                      <th className="rc-th-right">{t('rendererNext.runCenter.actionsHeader')}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {builtinAgents.map(agent => {
                      const busy = Boolean(agent.currentTaskId) || agent.health === 'busy';
                      const task = agent.currentTaskId ? taskById.get(agent.currentTaskId) : undefined;
                      return (
                        <tr key={agent.agentId}>
                          <td>
                            <div className="rc-actor-cell">
                              <TaskActorAvatar
                                agentId={agent.agentId}
                                runtimeKind={agent.runtimeKind}
                                agentMap={agentMap}
                                size={24}
                              />
                              <strong className="rc-actor-name">{agent.displayName}</strong>
                            </div>
                          </td>
                          <td>
                            <span className="rc-status-pill" data-tone={task ? taskTone(task) : busy ? 'running' : 'completed'}>
                              {task ? taskStatusLabel(t, task) : busy ? t('run_center.agent_health_busy') : t('rendererNext.runCenter.ready')}
                            </span>
                          </td>
                          <td className="rc-tnum">
                            {agent.stats.completed} / <span className={agent.stats.failed > 0 ? 'is-danger-text' : ''}>{agent.stats.failed}</span>
                          </td>
                          <td className="rc-td-right">
                            <div className="rc-inline-acts">
                              {agent.currentTaskId && (
                                <button type="button" className="rc-btn rc-btn--ghost" onClick={() => onOpenTask(agent.currentTaskId!)}>
                                  {t('rendererNext.runCenter.seeTask')}
                                </button>
                              )}
                              <button type="button" className="rc-btn rc-btn--secondary" onClick={() => onSelectAgent(agent.agentId)}>
                                {t('rendererNext.runCenter.assign')}
                              </button>
                            </div>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              )}
            </section>

            <section className="rc-sheet rc-card-pad">
              <div className="rc-card-head">
                <h3>{t('rendererNext.runCenter.externalCli')}</h3>
                <span className="rc-muted-note">{t('rendererNext.runCenter.gatewayHint')}</span>
              </div>
              {installedClis.length === 0 ? (
                <p className="rc-muted-note">{t('rendererNext.runCenter.noCli')}</p>
              ) : (
                <table className="rc-simple-table">
                  <tbody>
                    {installedClis.map(entry => {
                      const gw = gatewaysByCli.get(entry.type);
                      const running = Boolean(gw?.running);
                      const busy = busyKey === `cli:${entry.type}`;
                      return (
                        <tr key={entry.type}>
                          <td>
                            <div className="rc-actor-cell">
                              <ExecutorBadgeAvatar cli={entry.type} name={cliDisplayName(entry.type)} size={24} />
                              <div className="rc-cell-stack">
                                <strong>{cliDisplayName(entry.type)}</strong>
                                <small className="rc-muted-note">
                                  {running ? t('rendererNext.runCenter.gatewayRunning') + (gw?.agent_id ? ` · ${gw.agent_id}` : '') : t('rendererNext.runCenter.gatewayStopped')}
                                </small>
                              </div>
                            </div>
                          </td>
                          <td className="rc-td-right">
                            <div className="rc-inline-acts">
                              {running && gw?.agent_id && (
                                <button type="button" className="rc-btn rc-btn--ghost" onClick={() => onSelectAgent(gw.agent_id!)}>
                                  {t('rendererNext.runCenter.assign')}
                                </button>
                              )}
                              <button
                                type="button"
                                role="switch"
                                aria-checked={running}
                                aria-label={t(running ? 'rendererNext.runCenter.stopEngine' : 'rendererNext.runCenter.startEngine', undefined, { cli: cliDisplayName(entry.type) })}
                                className={`rc-switch${running ? ' is-on' : ''}`}
                                disabled={busy}
                                onClick={() => void toggleCli(entry.type, running)}
                              />
                            </div>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              )}

              {uninstalledClis.length > 0 && (
                <div className="rc-uninstalled-wrap">
                  <button type="button" className="rc-link-btn" onClick={() => setShowUninstalled(v => !v)}>
                    {showUninstalled ? t('rendererNext.runCenter.hideOtherCli') : t('rendererNext.runCenter.otherCliCount', undefined, { count: uninstalledClis.length })}
                  </button>
                  {showUninstalled && (
                    <div className="rc-uninstalled-list">
                      {uninstalledClis.map(item => (
                        <span key={item.type} className="rc-env-tag">{cliDisplayName(item.type)}</span>
                      ))}
                    </div>
                  )}
                </div>
              )}
            </section>
          </div>

          {/* Right 40%: Remote P3394 Nodes + External Channels */}
          <div className="rc-col-stack">
            <section className="rc-sheet rc-card-pad">
              <div className="rc-card-head">
                <h3>{t('rendererNext.runCenter.remoteNodes')}</h3>
                <button
                  type="button"
                  className="rc-btn rc-btn--secondary"
                  onClick={() => setRemoteForm({ label: '', endpoint: '', token: '', expectedIdentity: '' })}
                >
                  <Glyph name="plus" className="ui-icon" />
                  <span>{t('rendererNext.runCenter.addNode')}</span>
                </button>
              </div>

              {remoteForm && (
                <div className="rc-inline-form">
                  <input
                    className="rc-input"
                    placeholder={t('rendererNext.runCenter.nodeName')}
                    value={remoteForm.label}
                    onChange={e => setRemoteForm({ ...remoteForm, label: e.target.value })}
                  />
                  <input
                    className="rc-input"
                    placeholder={t('rendererNext.runCenter.nodeAddress')}
                    value={remoteForm.endpoint}
                    onChange={e => setRemoteForm({ ...remoteForm, endpoint: e.target.value })}
                  />
                  <input
                    className="rc-input"
                    type="password"
                    placeholder={remoteForm.id ? t('rendererNext.runCenter.tokenKeep') : t('rendererNext.runCenter.nodeToken')}
                    value={remoteForm.token}
                    onChange={e => setRemoteForm({ ...remoteForm, token: e.target.value })}
                  />
                  <input
                    className="rc-input"
                    placeholder={t('rendererNext.runCenter.nodeIdentity')}
                    value={remoteForm.expectedIdentity}
                    onChange={e => setRemoteForm({ ...remoteForm, expectedIdentity: e.target.value })}
                  />
                  <div className="rc-inline-form-acts">
                    <button type="button" className="rc-btn rc-btn--ghost" onClick={() => setRemoteForm(null)}>{t('common.cancel')}</button>
                    <button type="button" className="rc-btn rc-btn--primary" disabled={busyKey === 'remote:save'} onClick={() => void saveRemoteNode()}>
                      {busyKey === 'remote:save' ? t('rendererNext.runCenter.saving') : t('rendererNext.runCenter.saveNode')}
                    </button>
                  </div>
                </div>
              )}

              {remoteNodes.length === 0 && !remoteForm ? (
                <p className="rc-muted-note">{t('rendererNext.runCenter.noNodes')}</p>
              ) : (
                <table className="rc-simple-table">
                  <tbody>
                    {remoteNodes.map(node => (
                      <tr key={node.id}>
                        <td>
                          <div className="rc-cell-stack">
                            <strong>{node.label}</strong>
                            <small className="rc-mono-dim">{node.endpoint}</small>
                          </div>
                        </td>
                        <td className="rc-td-right">
                          <div className="rc-inline-acts">
                            <button
                              type="button"
                              className="rc-btn rc-btn--ghost"
                              disabled={busyKey === `remote:${node.id}`}
                              onClick={() => void probeRemote(node)}
                            >
                              {busyKey === `remote:${node.id}` ? t('rendererNext.runCenter.probing') : t('rendererNext.runCenter.checkNode')}
                            </button>
                            <button
                              type="button"
                              className="rc-btn rc-btn--secondary"
                              onClick={() => setRemoteForm({
                                id: node.id,
                                label: node.label,
                                endpoint: node.endpoint,
                                token: '',
                                expectedIdentity: node.expected_identity || '',
                              })}
                            >
                              {t('common.edit')}
                            </button>
                          </div>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </section>

            <section className="rc-sheet rc-card-pad">
              <div className="rc-card-head">
                <h3>{t('rendererNext.runCenter.channelHeader')}</h3>
                <span className="rc-muted-note">{t('rendererNext.runCenter.channelsCount', undefined, { count: registry.channels.length })}</span>
              </div>
              {registry.channels.length === 0 ? (
                <p className="rc-muted-note">{t('rendererNext.runCenter.noChannels')}</p>
              ) : (
                <table className="rc-simple-table">
                  <tbody>
                    {registry.channels.map(ch => (
                      <tr key={ch.channelId}>
                        <td>
                          <div className="rc-cell-stack">
                            <strong>{ch.displayName}</strong>
                            <small className="rc-muted-note">{ch.platform}</small>
                          </div>
                        </td>
                        <td className="rc-td-right">
                          <span className="rc-status-pill" data-tone={ch.health === 'ready' ? 'running' : ch.health === 'error' ? 'failed' : 'pending'}>
                            {ch.health === 'ready' ? t('rendererNext.runCenter.online') : ch.health === 'error' ? t('run_center.agent_health_error') : t('run_center.agent_health_offline')}
                          </span>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </section>
          </div>
        </div>
      ) : (
        /* Worktrees Dedicated Clean Sheet */
        <section className="rc-sheet rc-card-pad">
          <div className="rc-card-head">
            <div>
              <h3>{t('rendererNext.runCenter.worktrees')}</h3>
              <p className="rc-card-desc">
                {worktreeProjection
                  ? t('rendererNext.runCenter.repositoryBranch', undefined, { branch: worktreeProjection.repository.branch, path: worktreeProjection.repository.path })
                  : worktreeError || t('rendererNext.runCenter.noRepository')}
              </p>
            </div>
            {worktreeProjection && (
              <button type="button" className="rc-btn rc-btn--primary" onClick={() => setShowCreateWt(v => !v)}>
                <Glyph name="plus" className="ui-icon" />
                <span>{t('rendererNext.runCenter.newBranch')}</span>
              </button>
            )}
          </div>

          {showCreateWt && worktreeProjection && (
            <div className="rc-inline-form rc-inline-form--row">
              <input
                className="rc-input"
                placeholder={t('rendererNext.runCenter.branchNameHint')}
                value={branchName}
                onChange={e => setBranchName(e.target.value)}
              />
              <input
                className="rc-input"
                placeholder={t('rendererNext.runCenter.baseBranchHint')}
                value={baseRef}
                onChange={e => setBaseRef(e.target.value)}
              />
              <button
                type="button"
                className="rc-btn rc-btn--primary"
                disabled={!branchName.trim() || busyKey === 'wt:create'}
                onClick={() => void handleCreateWorktree()}
              >
                {busyKey === 'wt:create' ? t('rendererNext.runCenter.creating') : t('rendererNext.runCenter.create')}
              </button>
            </div>
          )}

          {worktrees.length === 0 ? (
            <p className="rc-muted-note">{t('rendererNext.runCenter.noWorktrees')}</p>
          ) : (
            <table className="rc-simple-table">
              <thead>
                <tr>
                  <th>{t('rendererNext.runCenter.branchHeader')}</th>
                  <th>{t('rendererNext.runCenter.state')}</th>
                  <th>{t('rendererNext.runCenter.commitHeader')}</th>
                  <th className="rc-th-right">{t('rendererNext.runCenter.actionsHeader')}</th>
                </tr>
              </thead>
              <tbody>
                {worktrees.map(wt => (
                  <tr key={wt.path}>
                    <td>
                      <div className="rc-cell-stack">
                        <strong className="rc-mono-code">{wt.branch}</strong>
                        <small className="rc-muted-note">{wt.name}</small>
                      </div>
                    </td>
                    <td>
                      <span className="rc-status-pill" data-tone={wt.dirty ? 'attention' : 'running'}>
                        {wt.dirty ? t('rendererNext.runCenter.uncommitted') : t('rendererNext.runCenter.verifiedClean')}
                      </span>
                    </td>
                    <td><code className="rc-mono-dim">{wt.head.slice(0, 7)}</code></td>
                    <td className="rc-td-right">
                      <div className="rc-inline-acts">
                        <button type="button" className="rc-btn rc-btn--secondary" onClick={() => onSelectWorktree(wt.name)}>
                          {t('rendererNext.runCenter.assignHere')}
                        </button>
                        <button
                          type="button"
                          className="rc-btn rc-btn--ghost-danger"
                          disabled={busyKey === `wt:${wt.branch}`}
                          onClick={() => void handleRemoveWorktree(wt.path, wt.branch)}
                        >
                          {t('common.remove')}
                        </button>
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </section>
      )}
    </div>
  );
}
