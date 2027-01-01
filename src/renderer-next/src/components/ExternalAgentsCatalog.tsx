import { useCallback, useEffect, useId, useRef, useState, type FormEvent } from 'react';
import {
  addRemoteAgentNode, editRemoteAgentNode, testRemoteAgentNode, readExternalAgents, readRemoteAgentNodes, startExternalAgent,
  stopExternalAgent, toggleExternalAgentPeer, revokeExternalAgentPeer, removeRemoteAgentNode,
  type ExternalAgentsSnapshot, type RemoteAgentNode,
} from '../api/externalAgents';
import type { useI18n } from '../i18n';
import { RemoteServiceDialog } from './RemoteServiceDialog';
import { ContactsDialog } from './ContactsDialog';
import { SettingsConfirm } from './DesktopSettingsControls';
import { Button, Field } from './SharedFormControls';
import { StatusPill } from './SharedPageParts';
import { ExecutorBadgeAvatar } from './RunCenterAvatar';
import './external-agents.css';
import { buildExternalAgentCards, externalAgentDefaultName } from './externalAgentPresets';

type T = ReturnType<typeof useI18n>['t'];
type ConnectionState = 'waiting' | 'online' | 'offline' | 'disabled';
type ReadState = 'loading' | 'ready' | 'error';
type PendingRemoval = { kind: 'peer'; agentId: string } | { kind: 'remote'; node: RemoteAgentNode };

const cliNames: Record<string, string> = {
  claude: 'Claude Code',
  codex: 'Codex',
  openclaw: 'OpenClaw',
  opencode: 'OpenCode',
  hermes: 'Hermes',
  workbuddy: 'WorkBuddy',
  dsh: 'DeepSeek Harness',
  zcode: 'ZCode',
  gemini: 'Gemini CLI',
  aider: 'Aider',
};

function httpOrigin(input: string, configInput = false): string | null {
  try {
    const url = new URL(input);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return null;
    if (configInput && (url.pathname !== '/' || url.search || url.hash)) return null;
    return url.origin;
  } catch {
    return null;
  }
}

function connectionState(peers: ExternalAgentsSnapshot['peers'], identity?: string, endpoint?: string,
  gateway?: ExternalAgentsSnapshot['gateways'][number]): ConnectionState {
  if (!identity || !endpoint) return 'waiting';
  const peer = peers.find(item => item.agent_id === identity);
  if (!peer) return 'waiting';
  if (peer.disabled) return 'disabled';
  if (gateway) {
    if (peer.gateway_pid !== undefined && peer.gateway_pid !== gateway.pid) return 'waiting';
    if (peer.endpoints.length !== 1 || peer.endpoints[0] !== endpoint) return 'waiting';
  } else if (!peer.endpoints.some(candidate => httpOrigin(candidate) === endpoint)) return 'waiting';
  return peer.online ? 'online' : 'offline';
}

function gatewayState(gateway: ExternalAgentsSnapshot['gateways'][number], peers: ExternalAgentsSnapshot['peers']) {
  return connectionState(peers, gateway.agent_id, gateway.port ? `http://127.0.0.1:${gateway.port}` : undefined, gateway);
}

function connectionLabel(status: ConnectionState, t: T): string {
  if (status === 'online') return t('dashboard.node_online', '在线');
  if (status === 'offline') return t('dashboard.node_offline', '离线');
  if (status === 'disabled') return t('rendererNext.connections.disabled', '已停用');
  return t('rendererNext.externalAgents.awaitingHandshake', '已配置，等待握手');
}

function ConnectionPill({ status, t }: { status: ConnectionState; t: T }) {
  return <StatusPill tone={status === 'online' ? 'success' : status === 'waiting' ? 'attention' : 'neutral'}
    label={connectionLabel(status, t)} />;
}

export function ExternalAgentsCatalog({ t, accountGeneration, onRefreshAgents }: {
  t: T;
  accountGeneration: { current: number };
  onRefreshAgents?: () => Promise<void> | void;
}) {
  const [local, setLocal] = useState<ExternalAgentsSnapshot | null>(null);
  const [localState, setLocalState] = useState<ReadState>('loading');
  const [remote, setRemote] = useState<RemoteAgentNode[]>([]);
  const [remoteStateStatus, setRemoteStateStatus] = useState<ReadState>('loading');
  const [active, setActive] = useState<string | null>(null);
  const [editor, setEditor] = useState<RemoteAgentNode | 'new' | null>(null);
  const [serviceNode, setServiceNode] = useState<RemoteAgentNode | null>(null);
  const editing = editor && editor !== 'new' ? editor : null;
  const [actionError, setActionError] = useState('');
  const [formError, setFormError] = useState('');
  const [notice, setNotice] = useState('');
  const [pendingRemoval, setPendingRemoval] = useState<PendingRemoval | null>(null);
  const lock = useRef<string | null>(null);
  const mounted = useRef(false);
  const request = useRef(0);
  const formId = useId();

  const refresh = useCallback(async (force = false) => {
    const account = accountGeneration.current;
    const serial = ++request.current;
    const current = () => mounted.current && accountGeneration.current === account && request.current === serial;
    setLocalState('loading');
    setRemoteStateStatus('loading');
    const [localRead, remoteRead] = await Promise.allSettled([
      readExternalAgents(force), readRemoteAgentNodes(),
    ]);
    if (!current()) return;
    if (localRead.status === 'fulfilled') {
      setLocal(localRead.value);
      setLocalState('ready');
    } else {
      setLocal(null);
      setLocalState('error');
    }
    if (remoteRead.status === 'fulfilled') {
      setRemote(remoteRead.value);
      setRemoteStateStatus('ready');
    } else {
      setRemote([]);
      setRemoteStateStatus('error');
    }
    return { localRead, remoteRead };
  }, [accountGeneration]);

  useEffect(() => {
    mounted.current = true;
    void refresh();
    return () => { mounted.current = false; request.current += 1; };
  }, [refresh]);

  async function start(cli: string) {
    const card = buildExternalAgentCards(local).find(item => item.type === cli);
    if (lock.current || !card?.available) return;
    const account = accountGeneration.current;
    const current = () => mounted.current && accountGeneration.current === account;
    lock.current = cli;
    setActive(cli);
    setActionError('');
    setNotice('');
    try {
      const receipt = await startExternalAgent(cli, externalAgentDefaultName(cli));
      if (!current()) return;
      const readback = await refresh();
      if (!current()) return;
      const snapshot = readback?.localRead.status === 'fulfilled' ? readback.localRead.value : null;
      const managed = snapshot?.gateways.find(item => item.running && item.cli === cli && item.agent_id === receipt.agent_id);
      const registered = snapshot && managed && gatewayState(managed, snapshot.peers) === 'online';
      setNotice(registered
        ? t('rendererNext.externalAgents.gatewayRegistered', '已在节点名册中确认网关在线。')
        : t('rendererNext.externalAgents.gatewayStarted', '网关启动已返回。刷新后可查看节点登记状态。'));
      await onRefreshAgents?.();
    } catch (error) {
      if (!current()) return;
      const reason = error instanceof Error ? error.message : String(error);
      console.error('[external-agents] start failed', { cli, reason });
      // IPC 拒绝码形如 `p3394_bridge_unavailable` / `p3394_gateway_registration_timeout: …`，
      // 只展示安全码片段（可能带私有路径的 detail 仅落日志，不进界面）。
      const code = /^(p3394_[a-z_]+)/.exec(reason)?.[1];
      setActionError(t('dashboard.gateway_toggle_failed', '操作失败，请重试')
        + (code ? `（${code}）` : ''));
    } finally {
      lock.current = null;
      if (current()) setActive(null);
    }
  }

  async function stop(cli: string) {
    if (lock.current || !local?.gateways.some(item => item.running && item.cli === cli)) return;
    const account = accountGeneration.current;
    const current = () => mounted.current && accountGeneration.current === account;
    lock.current = 'stop:' + cli;
    setActive('stop:' + cli);
    setActionError('');
    setNotice('');
    try {
      await stopExternalAgent(cli);
      if (!current()) return;
      await refresh();
      if (current()) setNotice(t('rendererNext.externalAgents.gatewayStopped', '已停止本机外接网关。'));
    } catch {
      if (current()) setActionError(t('dashboard.gateway_toggle_failed', '操作失败，请重试'));
    } finally {
      lock.current = null;
      if (current()) setActive(null);
    }
  }

  async function togglePeer(agentId: string, disabled: boolean) {
    if (lock.current || localState !== 'ready') return;
    const account = accountGeneration.current;
    const current = () => mounted.current && accountGeneration.current === account;
    lock.current = 'peer:' + agentId;
    setActive('peer:' + agentId);
    setActionError('');
    setNotice('');
    try {
      const result = await toggleExternalAgentPeer(agentId, disabled);
      if (!current()) return;
      if (!result.ok) {
        setActionError(t('agents.peers.action_failed', '操作失败，请重试'));
        await refresh();
        return;
      }
      await refresh();
      if (current()) setNotice(t('agents.peers.toggled', undefined, { name: agentId }));
    } catch {
      if (current()) setActionError(t('agents.peers.action_failed', '操作失败，请重试'));
    } finally {
      lock.current = null;
      if (current()) setActive(null);
    }
  }

  async function revokePeer(agentId: string) {
    if (lock.current || localState !== 'ready') return;
    const account = accountGeneration.current;
    const current = () => mounted.current && accountGeneration.current === account;
    lock.current = 'peer:' + agentId;
    setActive('peer:' + agentId);
    setActionError('');
    setNotice('');
    try {
      const result = await revokeExternalAgentPeer(agentId);
      if (!current()) return;
      if (!result.ok) {
        setActionError(t('agents.peers.action_failed', '操作失败，请重试'));
        await refresh();
        return;
      }
      await refresh();
      if (current()) setNotice(t('agents.peers.removed', undefined, { name: agentId }));
    } catch {
      if (current()) setActionError(t('agents.peers.action_failed', '操作失败，请重试'));
    } finally {
      lock.current = null;
      if (current()) setActive(null);
    }
  }

  async function removeNode(node: RemoteAgentNode) {
    if (lock.current || remoteStateStatus !== 'ready') return;
    const account = accountGeneration.current;
    const current = () => mounted.current && accountGeneration.current === account;
    lock.current = 'remote-remove:' + node.id;
    setActive('remote-remove:' + node.id);
    setActionError('');
    setNotice('');
    try {
      const result = await removeRemoteAgentNode(node.id);
      if (!current()) return;
      if (!result.ok) {
        setActionError(t('rendererNext.externalAgents.removeRemoteFailed', '未能移除远端节点，请重试。'));
        await refresh();
        return;
      }
      await refresh();
      if (current()) setNotice(t('rendererNext.externalAgents.remoteRemoved', '已移除远端节点。'));
    } catch {
      if (current()) setActionError(t('rendererNext.externalAgents.removeRemoteFailed', '未能移除远端节点，请重试。'));
    } finally {
      lock.current = null;
      if (current()) setActive(null);
    }
  }

  function askRemovePeer(agentId: string) {
    if (lock.current || localState !== 'ready') return;
    setPendingRemoval({ kind: 'peer', agentId });
  }

  function askRemoveNode(node: RemoteAgentNode) {
    if (lock.current || remoteStateStatus !== 'ready') return;
    setPendingRemoval({ kind: 'remote', node });
  }

  async function probe(node: RemoteAgentNode) {
    if (lock.current || !node.enabled || remoteStateStatus !== 'ready') return;
    const account = accountGeneration.current;
    const current = () => mounted.current && accountGeneration.current === account;
    lock.current = node.id;
    setActive(node.id);
    setNotice('');
    setActionError('');
    try {
      const result = await testRemoteAgentNode(node.id);
      if (!current()) return;
      if (!result.ok) {
        setActionError(node.label + ' · ' + (result.error.reason === 'identity_mismatch'
          ? t('rendererNext.externalAgents.identityMismatch') : t('dashboard.test_failed')));
        return;
      }
      await refresh();
      if (!current()) return;
      setNotice(node.label + ' · ' + t('dashboard.test_ok', undefined, { id: result.peer_agent_id })
        + ' ' + t('remote_service.connection_only'));
    } catch {
      if (current()) setActionError(t('dashboard.test_failed'));
    } finally {
      lock.current = null;
      if (current()) setActive(null);
    }
  }

  async function register(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (lock.current) return;
    const form = event.currentTarget;
    const fields = new FormData(form);
    const tokenField = form.elements.namedItem('token');
    const endpoint = httpOrigin(String(fields.get('endpoint') ?? '').trim(), true);
    const token = String(fields.get('token') ?? '').trim();
    const identity = String(fields.get('identity') ?? '').trim();
    if (editing && endpoint && endpoint !== editing.endpoint && !token) {
      setFormError(t('rendererNext.externalAgents.newAddressToken'));
      return;
    }
    if (!endpoint || (!editing && !token)) {
      setFormError(t('rendererNext.externalAgents.invalidEndpoint', '请输入节点地址和访问令牌。地址只包含协议、主机和端口。'));
      return;
    }
    const account = accountGeneration.current;
    const current = () => mounted.current && accountGeneration.current === account;
    if (tokenField instanceof HTMLInputElement) tokenField.value = '';
    lock.current = 'remote';
    setActive('remote');
    setNotice('');
    setFormError('');
    try {
      const input = { label: String(fields.get('label') ?? '').trim(), endpoint,
        ...(identity ? { expected_identity: identity } : {}) };
      const result = editing
        ? await editRemoteAgentNode({ ...input, id: editing.id, ...(token ? { token } : {}) })
        : await addRemoteAgentNode({ ...input, token });
      if (!current()) return;
      if (!result.ok) {
        setFormError(result.error.reason === 'duplicate_endpoint'
          ? t('rendererNext.externalAgents.duplicateEndpoint', '这个节点地址已经登记。')
          : t('dashboard.remote_add_failed', '保存失败'));
        return;
      }
      setEditor(null);
      const readback = await refresh();
      if (!current()) return;
      const saved = readback?.remoteRead.status === 'fulfilled'
        && readback.remoteRead.value.some(node => node.id === result.node.id && node.endpoint === endpoint
          && (!editing || node.id === editing.id) && node.label === result.node.label
          && node.expected_identity === (identity || editing?.expected_identity));
      setNotice(saved
        ? t('rendererNext.externalAgents.remoteSaved', '已保存并读回节点配置。在线状态由对端握手后确认。')
        : t('rendererNext.externalAgents.remoteReadbackPending', '保存已返回。刷新节点列表核对登记状态。'));
    } catch {
      if (current()) setFormError(t('dashboard.remote_add_failed', '保存失败'));
    } finally {
      lock.current = null;
      if (current()) setActive(null);
    }
  }

  const cliRows = localState === 'ready' ? buildExternalAgentCards(local) : [];
  const peers = localState === 'ready' ? local?.peers ?? [] : [];
  return <section className="plugin-page" aria-labelledby="external-agents-title" data-external-agents-page>
    <header className="plugin-header">
      <h2 id="external-agents-title">{t('rendererNext.externalAgents.title', '外接智能体')}</h2>
      <Button iconOnly icon="refresh" label={t('agent_modal.ext_rescan', '重新扫描')} attrs={{ 'data-external-refresh': '' }}
        disabled={Boolean(active) || (localState === 'loading' && remoteStateStatus === 'loading')}
        onClick={() => { setNotice(''); setActionError(''); void refresh(true); }} />
    </header>

    <p className="plugin-meta" data-external-access-hint>{t('rendererNext.externalAgents.accessHint')}</p>
    {notice && <p className="task-continuation-ok" role="status">{notice}</p>}
    {actionError && <p className="plugin-install-error" role="alert">{actionError}</p>}
    <section className="connection-section" aria-labelledby="external-agents-local">
      <h3 id="external-agents-local">{t('dashboard.local_section', '外接 · 本机')}</h3>
      {localState === 'loading' && <p className="state-row" role="status">
        {t('agent_modal.ext_cli_scanning', '正在扫描本机 CLI…')}
      </p>}
      {localState === 'error' && <p className="state-row" role="alert">
        {t('rendererNext.externalAgents.localReadFailed', '无法读取本机智能体，请重新扫描。')}
      </p>}
      {cliRows.length > 0 && <ul className="external-agents-rows external-agent-cards">
        {cliRows.map(entry => {
          const running = local?.gateways.find(item => item.cli === entry.type && item.running);
          const status = running && gatewayState(running, peers);
          return <li className="external-agent-row external-agent-card" key={entry.type} data-external-local-type={entry.type}>
            <ExecutorBadgeAvatar cli={entry.type} name={cliNames[entry.type] ?? entry.type} size={32} />
            <div className="external-agent-summary">
              <strong>{cliNames[entry.type] ?? entry.type}</strong>
              {entry.version && <span className="plugin-meta">{entry.version}</span>}
              {entry.boundNames.length > 0 && <span className="plugin-meta" data-external-local-bound>
                {t('agent_modal.ext_card_bound', '已接入 {n} 个', { n: entry.boundNames.length })}
              </span>}
            </div>
            {status ? <div className="task-card-actions">
              <span data-external-local-state={status}><ConnectionPill status={status} t={t} /></span>
              {running && <Button size="sm" disabled={Boolean(active) || localState !== 'ready'}
                loading={active === 'stop:' + entry.type}
                attrs={{ 'data-external-local-stop': entry.type }} onClick={() => void stop(entry.type)}
                label={t('agents.gateway_stop', 'Stop')} />}
            </div> : entry.available ? <Button size="sm" disabled={Boolean(active) || localState !== 'ready'}
              attrs={{ 'data-external-local-start': entry.type }} onClick={() => void start(entry.type)}
              label={active === entry.type ? t('rendererNext.externalAgents.starting', '正在启动…') : t('agent_modal.ext_confirm', '接入')} /> :
              <span data-external-local-unavailable><StatusPill tone="neutral" label={t('agent_modal.ext_card_missing', '未检测到 · 点击看原因')} /></span>}
          </li>;
        })}
      </ul>}
    </section>

    <section className="connection-section" aria-labelledby="external-agents-remote">
      <div className="external-agents-section-title">
        <h3 id="external-agents-remote">{t('dashboard.remote_section', '外接 · 远端')}</h3>
        <Button label={t('rendererNext.externalAgents.addRemote', '登记远端节点')} attrs={{ 'data-external-remote-open': '' }}
          disabled={Boolean(active)} onClick={() => { setFormError(''); setActionError(''); setEditor('new'); }} />
      </div>
      {remoteStateStatus === 'loading' && <p className="state-row" role="status">{t('dashboard.loading', '正在加载…')}</p>}
      {remoteStateStatus === 'error' && <p className="state-row" role="alert">
        {t('rendererNext.externalAgents.remoteReadFailed', '无法读取已登记的远端节点。')}
      </p>}
      {remoteStateStatus === 'ready' && !remote.length && <p className="state-row">{t('dashboard.remote_empty', '还没有远端节点')}</p>}
      {remoteStateStatus === 'ready' && remote.length > 0 && <ul className="external-agents-rows">
        {remote.map(node => {
          const status = node.enabled ? connectionState(peers, node.expected_identity, httpOrigin(node.endpoint) ?? undefined) : 'disabled';
          return <li className="external-agent-row" key={node.id} data-external-remote-node={node.id}>
            <div className="external-agent-summary">
              <strong>{node.label}</strong>
              <span className="plugin-meta">{node.endpoint}</span>
              {node.expected_identity && <span className="plugin-meta">{node.expected_identity}</span>}
            </div>
            <span data-external-remote-state={status}>
              <ConnectionPill status={status} t={t} />
            </span>
            <div className="task-card-actions">
              <Button size="sm" disabled={!node.enabled || Boolean(active)} label={t('remote_service.details')}
                attrs={{ 'data-remote-node-detail': node.id }} onClick={() => setServiceNode(node)} />
              <Button size="sm" disabled={Boolean(active) || remoteStateStatus !== 'ready'}
                label={t('common.edit')} attrs={{ 'data-remote-edit': node.id }}
                onClick={() => { setFormError(''); setActionError(''); setEditor(node); }} />
              <Button size="sm" disabled={!node.enabled || Boolean(active) || remoteStateStatus !== 'ready'}
                label={active === node.id ? t('dashboard.remote_testing') : t('dashboard.test')}
                loading={active === node.id} attrs={{ 'data-remote-test': node.id }} onClick={() => void probe(node)} />
              <Button size="sm" role="danger" disabled={Boolean(active) || remoteStateStatus !== 'ready'}
                loading={active === 'remote-remove:' + node.id}
                label={t('common.remove', 'Remove')} attrs={{ 'data-remote-remove': node.id }}
                onClick={() => askRemoveNode(node)} />
            </div>
          </li>;
        })}
      </ul>}
    </section>

    <section className="external-agents-section" aria-labelledby="external-agents-peers">
      <h3 id="external-agents-peers">{t('agents.peers.title', '已接入节点')}</h3>
      {localState === 'ready' && !peers.length && <p className="state-row">{t('agents.peers.none', '还没有接入的节点')}</p>}
      {peers.length > 0 && <ul className="external-agents-rows">
        {peers.map(peer => {
          const disabled = peer.disabled === true;
          const stateKey = disabled ? 'agents.peers.state_disabled' : peer.online ? 'agents.peers.state_online' : 'agents.peers.state_offline';
          const busy = active === 'peer:' + peer.agent_id;
          return <li className="external-agent-row" key={peer.agent_id} data-external-peer={peer.agent_id}>
            <div className="external-agent-summary">
              <strong>{peer.agent_id}</strong>
              <span className="plugin-meta">{peer.endpoints.join(' · ')}</span>
            </div>
            <span className="plugin-status" data-external-peer-state={disabled ? 'disabled' : peer.online ? 'online' : 'offline'}>
              {t(stateKey, disabled ? '已停用' : peer.online ? '在线' : '离线')}
            </span>
            <div className="task-card-actions">
              <Button size="sm" disabled={Boolean(active) || localState !== 'ready'} loading={busy}
                label={disabled ? t('agents.peers.action_enable', '启用') : t('agents.peers.action_disable', '停用')}
                attrs={{ 'data-external-peer-toggle': peer.agent_id, 'data-external-peer-disabled': String(disabled) }}
                onClick={() => void togglePeer(peer.agent_id, !disabled)} />
              <Button size="sm" role="danger" disabled={Boolean(active) || localState !== 'ready'} loading={busy}
                label={t('agents.peers.action_remove', '移除')}
                attrs={{ 'data-external-peer-revoke': peer.agent_id }}
                onClick={() => askRemovePeer(peer.agent_id)} />
            </div>
          </li>;
        })}
      </ul>}
    </section>

    {serviceNode && <RemoteServiceDialog t={t} node={serviceNode} accountGeneration={accountGeneration}
      onClose={() => setServiceNode(null)} />}
    {editor && <ContactsDialog
      title={editing ? t('common.edit') + ' · ' + editing.label : t('rendererNext.externalAgents.addRemote', '登记远端节点')}
      description={t('rendererNext.externalAgents.remoteHelp', '复制对端提供的地址与访问令牌。对端身份和在线状态在握手后确认。')}
      initialFocus="[data-external-remote-endpoint]"
      onClose={() => { if (!lock.current) setEditor(null); }}
      footer={<>
        <Button label={t('common.cancel')} disabled={Boolean(active)} onClick={() => setEditor(null)} />
        <Button role="primary" submitForm={formId} disabled={Boolean(active)} attrs={{ 'data-external-remote-submit': '' }}
          label={active === 'remote' ? t('rendererNext.externalAgents.saving') : t('common.save')} />
      </>}>
      <form id={formId} className="external-agent-form" onSubmit={event => void register(event)}>
        <label>{t('dashboard.form_label')}
          <Field id={formId + '-label'} defaultValue={editing?.label} disabled={Boolean(active)}
            attrs={{ name: 'label', 'data-external-remote-label': '', maxlength: 80 }} />
        </label>
        <label>{t('dashboard.form_endpoint')}
          <Field id={formId + '-endpoint'} type="url" defaultValue={editing?.endpoint} required disabled={Boolean(active)}
            attrs={{ name: 'endpoint', 'data-external-remote-endpoint': '' }} />
        </label>
        <label>{t('dashboard.form_identity')}
          <Field id={formId + '-identity'} defaultValue={editing?.expected_identity} required={Boolean(editing?.expected_identity)}
            disabled={Boolean(active)} attrs={{ name: 'identity', 'data-external-remote-identity': '' }} />
        </label>
        <label>{t(editing ? 'remote_service.token' : 'dashboard.form_token')}
          <Field id={formId + '-token'} type="password" required={!editing} disabled={Boolean(active)}
            attrs={{ name: 'token', 'data-external-remote-token': '', autocomplete: 'off' }} />
        </label>
        <p>{t('remote_service.connection_only')}</p>
        {formError && <p className="plugin-install-error" role="alert">{formError}</p>}
      </form>
    </ContactsDialog>}
    {pendingRemoval && <SettingsConfirm t={t} danger
      title={`${pendingRemoval.kind === 'peer' ? t('agents.peers.action_remove', 'Remove') : t('common.remove', 'Remove')} · ${pendingRemoval.kind === 'peer' ? pendingRemoval.agentId : pendingRemoval.node.label}`}
      description={pendingRemoval.kind === 'peer'
        ? t('agents.peers.remove_confirm', undefined, { name: pendingRemoval.agentId })
        : t('rendererNext.externalAgents.removeRemoteConfirm', undefined, { name: pendingRemoval.node.label })}
      action={pendingRemoval.kind === 'peer' ? t('agents.peers.action_remove', 'Remove') : t('common.remove', 'Remove')}
      onClose={() => setPendingRemoval(null)}
      onConfirm={() => {
        const pending = pendingRemoval;
        setPendingRemoval(null);
        if (!pending) return;
        if (pending.kind === 'peer') void revokePeer(pending.agentId);
        else void removeNode(pending.node);
      }} />}
  </section>;
}
