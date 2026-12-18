import { useCallback, useEffect, useId, useRef, useState, type FormEvent } from 'react';
import {
  addRemoteAgentNode, editRemoteAgentNode, testRemoteAgentNode, readExternalAgents, readRemoteAgentNodes, startExternalAgent,
  type ExternalAgentsSnapshot, type RemoteAgentNode,
} from '../api/externalAgents';
import type { useI18n } from '../i18n';
import { ContactsDialog } from './ContactsDialog';
import { Button, Field } from './SharedFormControls';
import './external-agents.css';

type T = ReturnType<typeof useI18n>['t'];
type RemoteState = 'waiting' | 'online' | 'offline' | 'disabled';
type ReadState = 'loading' | 'ready' | 'error';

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

function remoteState(node: RemoteAgentNode, peers: ExternalAgentsSnapshot['peers']): RemoteState {
  if (!node.enabled) return 'disabled';
  const endpoint = httpOrigin(node.endpoint);
  if (!endpoint || !node.expected_identity) return 'waiting';
  const exact = peers.find(peer => peer.agent_id === node.expected_identity
    && peer.endpoints.some(candidate => httpOrigin(candidate) === endpoint));
  if (!exact) return 'waiting';
  if (exact.disabled) return 'disabled';
  return exact.online ? 'online' : 'offline';
}

function remoteStatusLabel(status: RemoteState, t: T): string {
  if (status === 'online') return t('dashboard.node_online', '在线');
  if (status === 'offline') return t('dashboard.node_offline', '离线');
  if (status === 'disabled') return t('rendererNext.connections.disabled', '已停用');
  return t('rendererNext.externalAgents.awaitingHandshake', '已配置，等待握手');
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
  const editing = editor && editor !== 'new' ? editor : null;
  const [actionError, setActionError] = useState('');
  const [formError, setFormError] = useState('');
  const [notice, setNotice] = useState('');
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
    } else setLocalState('error');
    if (remoteRead.status === 'fulfilled') {
      setRemote(remoteRead.value);
      setRemoteStateStatus('ready');
    } else setRemoteStateStatus('error');
    return { localRead, remoteRead };
  }, [accountGeneration]);

  useEffect(() => {
    mounted.current = true;
    void refresh();
    return () => { mounted.current = false; request.current += 1; };
  }, [refresh]);

  async function start(cli: string) {
    if (lock.current || !local?.entries.some(entry => entry.type === cli && entry.available)) return;
    const account = accountGeneration.current;
    const current = () => mounted.current && accountGeneration.current === account;
    lock.current = cli;
    setActive(cli);
    setActionError('');
    setNotice('');
    try {
      const receipt = await startExternalAgent(cli);
      if (!current()) return;
      const readback = await refresh();
      if (!current()) return;
      const snapshot = readback?.localRead.status === 'fulfilled' ? readback.localRead.value : null;
      const registered = snapshot?.peers.some(peer => peer.agent_id === receipt.agent_id && !peer.disabled && peer.online);
      setNotice(registered
        ? t('rendererNext.externalAgents.gatewayRegistered', '已在节点名册中确认网关在线。')
        : t('rendererNext.externalAgents.gatewayStarted', '网关启动已返回。刷新后可查看节点登记状态。'));
      await onRefreshAgents?.();
    } catch {
      if (current()) setActionError(t('dashboard.gateway_toggle_failed', '操作失败，请重试'));
    } finally {
      lock.current = null;
      if (current()) setActive(null);
    }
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

  const cliRows = local?.entries.filter(entry => entry.available) ?? [];
  const peers = localState === 'ready' ? local?.peers ?? [] : [];
  return <section className="plugin-page" aria-labelledby="external-agents-title" data-external-agents-page>
    <header className="plugin-header">
      <h2 id="external-agents-title">{t('rendererNext.externalAgents.title', '外接智能体')}</h2>
      <Button iconOnly icon="refresh" label={t('agent_modal.ext_rescan', '重新扫描')} attrs={{ 'data-external-refresh': '' }}
        disabled={Boolean(active) || (localState === 'loading' && remoteStateStatus === 'loading')}
        onClick={() => { setNotice(''); setActionError(''); void refresh(true); }} />
    </header>

    {notice && <p className="task-continuation-ok" role="status">{notice}</p>}
    {actionError && <p className="plugin-install-error" role="alert">{actionError}</p>}
    <section className="external-agents-section" aria-labelledby="external-agents-local">
      <h3 id="external-agents-local">{t('dashboard.local_section', '外接 · 本机')}</h3>
      {localState === 'loading' && <p className="state-row" role="status">
        {t('agent_modal.ext_cli_scanning', '正在扫描本机 CLI…')}
      </p>}
      {localState === 'error' && <p className="state-row" role="alert">
        {t('rendererNext.externalAgents.localReadFailed', '无法读取本机智能体，请重新扫描。')}
      </p>}
      {localState === 'ready' && !cliRows.length && <p className="state-row">
        {t('dashboard.local_empty', '未检测到可用的本机 CLI')}
      </p>}
      {cliRows.length > 0 && <ul className="external-agents-rows">
        {cliRows.map(entry => {
          const running = local?.gateways.find(item => item.cli === entry.type && item.running);
          const online = running && peers.some(peer => peer.agent_id === running.agent_id && peer.online && !peer.disabled);
          return <li className="external-agent-row" key={entry.type}>
            <div className="external-agent-summary">
              <strong>{cliNames[entry.type] ?? entry.type}</strong>
              {entry.version && <span className="plugin-meta">{entry.version}</span>}
            </div>
            {running ? <span className={`plugin-status${online ? ' is-enabled' : ''}`}>
              {online ? t('dashboard.node_online', '在线') : t('dashboard.gateway_running', '网关运行中')}
            </span> : <Button disabled={Boolean(active) || localState !== 'ready'}
              attrs={{ 'data-external-local-start': entry.type }} onClick={() => void start(entry.type)}
              label={active === entry.type ? t('rendererNext.externalAgents.starting', '正在启动…') : t('agent_modal.ext_confirm', '接入')} />}
          </li>;
        })}
      </ul>}
    </section>

    <section className="external-agents-section" aria-labelledby="external-agents-remote">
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
      {remote.length > 0 && <ul className="external-agents-rows">
        {remote.map(node => {
          const status = remoteState(node, peers);
          return <li className="external-agent-row" key={node.id} data-external-remote-node={node.id}>
            <div className="external-agent-summary">
              <strong>{node.label}</strong>
              <span className="plugin-meta">{node.endpoint}</span>
              {node.expected_identity && <span className="plugin-meta">{node.expected_identity}</span>}
            </div>
            <span className={`plugin-status${status === 'online' ? ' is-enabled' : ''}`} data-external-remote-state={status}>
              {remoteStatusLabel(status, t)}
            </span>
            <div className="task-card-actions">
              <Button size="sm" disabled={Boolean(active) || remoteStateStatus !== 'ready'}
                label={t('common.edit')} attrs={{ 'data-remote-edit': node.id }}
                onClick={() => { setFormError(''); setActionError(''); setEditor(node); }} />
              <Button size="sm" disabled={!node.enabled || Boolean(active) || remoteStateStatus !== 'ready'}
                label={active === node.id ? t('dashboard.remote_testing') : t('dashboard.test')}
                loading={active === node.id} attrs={{ 'data-remote-test': node.id }} onClick={() => void probe(node)} />
            </div>
          </li>;
        })}
      </ul>}
    </section>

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
  </section>;
}
