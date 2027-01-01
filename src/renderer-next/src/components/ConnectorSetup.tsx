import { useCallback, useEffect, useRef, useState } from 'react';
import {
  addCustomConnector, answerConnectorInstall, authorizationResult, cancelAuthorization, cancelRuntime,
  connectEmail, connectorCatalog, connectorInstall, connectToken, prepareRuntime, refreshConnector,
  removeConnector, setConnectorEnabled, startAuthorization,
  type AuthorizationResult, type Connector, type ConnectorEntry, type ConnectorInstall,
} from '../api/connections';
import type { useI18n } from '../i18n';
import { ContactsDialog } from './ContactsDialog';
import { Button, Field } from './SharedFormControls';

type T = ReturnType<typeof useI18n>['t'];
type Account = { current: number };
type Notice = 'cancelled' | 'timeout' | 'failed' | 'connected' | 'removed' | 'refreshed' | 'enabled';
type Job = {
  id: string; name: string; generation: number;
  attempt?: string; installing?: boolean; cancelling?: boolean; unsubscribe?: () => void; timer?: number;
};
function release(job: Job) {
  job.unsubscribe?.();
  window.clearTimeout(job.timer);
}
async function stop(job: Job) {
  if (job.installing) return (await cancelRuntime(job.id)).cancelled;
  if (job.attempt) return (await cancelAuthorization(job.id, job.attempt)).cancelled;
  return false;
}

// One controller per catalog or workspace draft. Never replace the underlying workspace form.
export function useConnectorSetup(t: T, account: Account, enabled: boolean, readback: () => Promise<Connector[] | null>) {
  const [entries, setEntries] = useState<ConnectorEntry[]>([]);
  const [catalogError, setCatalogError] = useState(false);
  const [revision, setRevision] = useState(0);
  const [unmatched, setUnmatched] = useState(false);
  const [notice, setNotice] = useState<{ state: Notice; name: string }>();
  const [progress, setProgress] = useState<'starting' | 'installing' | 'waiting' | 'saving' | 'cancelling'>();
  const [editor, setEditor] = useState<{ entry?: ConnectorEntry; instance?: Connector }>();
  const [confirm, setConfirm] = useState<{ id: string; name: string; enable: boolean }>();
  const active = useRef<Job | null>(null);
  const reload = useCallback(() => setRevision(n => n + 1), []);
  const current = (job: Job) => active.current === job && account.current === job.generation;
  useEffect(() => {
    if (!enabled) return;
    const generation = account.current;
    let alive = true;
    void connectorCatalog().then(rows => {
      if (!alive || account.current !== generation) return;
      setEntries(rows);
      setCatalogError(false);
    }, () => {
      if (!alive || account.current !== generation) return;
      setEntries([]);
      setCatalogError(true);
    });
    return () => { alive = false; };
  }, [account, enabled, revision]);
  useEffect(() => () => {
    const job = active.current;
    active.current = null;
    if (job) {
      release(job);
      if (account.current === job.generation) void stop(job).catch(() => {});
    }
  }, [account]);

  function begin(id: string, name: string) {
    if (active.current) return;
    const job: Job = { id, name, generation: account.current };
    active.current = job;
    setNotice(undefined);
    setUnmatched(false);
    return job;
  }

  function finish(job: Job, state: Notice) {
    if (!current(job)) return;
    release(job);
    active.current = null;
    setProgress(undefined);
    setNotice({ name: job.name, state });
  }

  async function verify(job: Job, action: 'connected' | 'removed' | 'refreshed' | 'enabled' | 'failed') {
    if (!current(job)) return;
    release(job);
    job.attempt = undefined;
    setProgress('saving');
    const rows = await readback().catch(() => null);
    const row = rows?.find(item => item.id === job.id);
    const ok = rows && (action === 'removed' ? !row : action === 'enabled'
      ? row?.enabled === true : row?.status?.kind === 'connected');
    finish(job, ok ? action : 'failed');
  }

  async function cancel(job: Job, state: 'cancelled' | 'timeout' = 'cancelled') {
    if (!current(job) || job.cancelling) return;
    job.cancelling = true;
    setProgress('cancelling');
    try {
      const cancelled = await stop(job);
      if (!current(job)) return;
      if (!cancelled && !job.installing) return void verify(job, 'failed');
      finish(job, state);
    } catch {
      finish(job, 'failed');
    }
  }

  async function authorize(entry: ConnectorEntry) {
    const job = begin(entry.id, entry.display_name);
    if (!job) return;
    try {
      if (entry.runtime_installable) {
        job.installing = true;
        setProgress('installing');
        await prepareRuntime(job.id);
        if (!current(job) || job.cancelling) return;
        job.installing = false;
        reload();
      }
      setProgress('starting');
      // An immediate refusal may be pushed before the invoke promise resolves.
      const early = new Map<string, AuthorizationResult>();
      function outcome(result: AuthorizationResult) {
        if (!job || !current(job) || result.catalog_id !== job.id) return;
        if (!job.attempt) { early.set(result.attempt_id, result); return; }
        if (result.attempt_id !== job.attempt) return;
        if (result.result === 'success') void verify(job, 'connected');
        else finish(job, result.result === 'cancelled' ? 'cancelled' : result.code === 'flow_timeout' ? 'timeout' : 'failed');
      }
      const off = window.cogseed?.onPushEvent?.('connectors:oauth-result', raw => {
        const event = authorizationResult.safeParse(raw);
        if (event.success) outcome(event.data);
      });
      if (!off) return finish(job, 'failed');
      job.unsubscribe = off;
      const offMismatch = window.cogseed?.onPushEvent?.('connectors:oauth-unmatched', event => {
        if (current(job) && event.catalog_id === job.id && event.attempt_id === job.attempt) setUnmatched(true);
      });
      job.unsubscribe = () => { off(); offMismatch?.(); };
      job.attempt = (await startAuthorization(job.id)).attempt_id;
      if (!current(job)) {
        if (job.generation === account.current) await stop(job);
        return;
      }
      setProgress('waiting');
      // The host owns its provider deadline. This covers a lost terminal push.
      job.timer = window.setTimeout(() => void cancel(job, 'timeout'), 11 * 60_000);
      const result = early.get(job.attempt);
      early.clear();
      if (result) outcome(result);
    } catch {
      if (!job.cancelling) finish(job, 'failed');
    }
  }

  async function write(id: string, name: string, action: 'connected' | 'removed' | 'refreshed' | 'enabled',
    invoke: () => Promise<string>) {
    const job = begin(id, name);
    if (!job) return;
    setProgress('saving');
    setConfirm(undefined);
    setEditor(undefined);
    try {
      const target = await invoke();
      if (id && id !== target) throw new Error('invalid connector receipt');
      job.id = target;
      await verify(job, action);
    } catch {
      await verify(job, 'failed');
    }
  }

  function connectButton(entry: ConnectorEntry, instance?: Connector, enable = false) {
    const unavailable = entry.availability === 'visible_disabled' && !entry.runtime_installable;
    const label = t(unavailable ? 'connectors.toast.unsupported' : entry.runtime_installable ? 'connectors.runtime.install_connect'
      : enable ? 'rendererNext.connections.enable' : instance ? 'rendererNext.connector.reconnect' : 'connectors.action.connect');
    return <Button label={label} size="sm" disabled={!!progress || unavailable}
      attrs={{ 'data-connector-connect': entry.id, 'aria-label': label + ' · ' + entry.display_name }}
      onClick={() => {
        if (enable && !entry.runtime_installable) return setConfirm({ id: entry.id, name: entry.display_name, enable: true });
        if (entry.auth_mode === 'credentials' || entry.interactive_auth?.kind === 'paste') return setEditor({ entry, instance });
        void authorize(entry);
      }} />;
  }

  const job = active.current;
  const feedback = <>
    {catalogError && <div role="alert">{t('rendererNext.connections.mcpFailed')}
      <Button label={t('common.retry')} onClick={reload} /></div>}
    {notice && <p role={['failed', 'timeout'].includes(notice.state) ? 'alert' : 'status'} data-connector-notice={notice.state}>
      {t('rendererNext.connector.' + notice.state, undefined, { name: notice.name })}
    </p>}
    {progress && job && <ContactsDialog title={job.name} initialFocus="[data-connector-cancel]"
      onClose={() => { if (progress === 'waiting' || progress === 'installing') void cancel(job); }}
      footer={<Button label={t('common.cancel')} attrs={{ 'data-connector-cancel': '' }}
        disabled={progress !== 'waiting' && progress !== 'installing'} onClick={() => void cancel(job)} />}>
      <p role="status" data-connector-flow={job.id}>{t(progress === 'installing' ? 'connectors.runtime.downloading'
        : progress === 'waiting' ? 'rendererNext.connector.waiting' : 'rendererNext.connections.toggling')}</p>
      {unmatched && progress === 'waiting' && <p role="alert" data-connector-unmatched>{t('rendererNext.connector.unmatched')}</p>}
    </ContactsDialog>}
    {confirm && <ContactsDialog alert initialFocus="[data-connector-dismiss]"
      title={confirm.enable ? t('rendererNext.connections.confirmEnableTitle', undefined,
        { name: confirm.name, noun: t('rendererNext.connections.connectorNoun') })
        : t('connectors.confirm_disconnect_title', undefined, { name: confirm.name })}
      onClose={() => setConfirm(undefined)} footer={<>
        <Button label={t('common.cancel')} attrs={{ 'data-connector-dismiss': '' }} onClick={() => setConfirm(undefined)} />
        <Button role={confirm.enable ? 'primary' : 'danger'} attrs={{ [confirm.enable ? 'data-connector-confirm-enable' : 'data-connector-confirm-remove']: '' }}
          label={t(confirm.enable ? 'rendererNext.connections.enable' : 'connectors.action.disconnect')}
          onClick={() => void write(confirm.id, confirm.name, confirm.enable ? 'enabled' : 'removed', async () => {
            const ok = confirm.enable ? (await setConnectorEnabled(confirm.id, true)).enabled : (await removeConnector(confirm.id)).removed;
            if (!ok) throw new Error('connector rejected');
            return confirm.id;
          })} />
      </>}>
      <p>{t(confirm.enable ? 'rendererNext.connections.confirmToggleDescription' : 'connectors.confirm_disconnect_msg')}</p>
    </ContactsDialog>}
    {editor && <ConnectorEditor t={t} {...editor} onClose={() => setEditor(undefined)}
      onSave={(name, invoke) => void write(editor.entry?.id ?? '', name, 'connected', invoke)} />}
  </>;
  return {
    feedback, entries, reload, connectButton,
    custom: <Button label={t('connectors.action.add_custom')} size="sm" attrs={{ 'data-connector-custom': '' }}
      onClick={() => setEditor({})} />,
    actions: (row: Connector) => <>
      <Button size="sm" iconOnly icon="refresh" label={t('rendererNext.connections.refreshTools', '刷新工具')}
        attrs={{ 'data-connector-refresh': row.id }}
        onClick={() => void write(row.id, row.display_name, 'refreshed', async () => (await refreshConnector(row.id)).instance.id)} />
      <Button size="sm" role="danger" className="connection-action-danger" label={t('connectors.action.disconnect')} attrs={{ 'data-connector-remove': row.id }}
        onClick={() => setConfirm({ id: row.id, name: row.display_name, enable: false })} />
    </>,
  };
}

function pairs(raw: string, separator: string) {
  const items: [string, string][] = [];
  for (const line of raw.split(/\r?\n/).filter(line => line.trim())) {
    const index = line.indexOf(separator);
    const key = line.slice(0, index).trim();
    if (index <= 0 || !key) return null;
    items.push([key, line.slice(index + 1).trim()]);
  }
  return Object.fromEntries(items);
}

function ConnectorEditor({ t, entry, instance, onClose, onSave }: {
  t: T; entry?: ConnectorEntry; instance?: Connector; onClose: () => void;
  onSave: (name: string, invoke: () => Promise<string>) => void;
}) {
  const [kind, setKind] = useState('streamable-http');
  const [invalid, setInvalid] = useState(false);
  const mail = entry?.auth_mode === 'credentials';
  const settings = instance?.email_settings;
  const enterprise = entry?.id === 'email-enterprise';
  const local = kind === 'stdio';
  const input = (name: string, key: string, value = '', multiline = false) =>
    <label>{t('connectors.' + key)}
      <Field id={'connector-' + name} attrs={{ name, autocomplete: 'off', spellcheck: 'false' }}
        kind={multiline ? 'textarea' : undefined} type={name === 'secret' ? 'password' : 'text'}
        defaultValue={value} required={!multiline && name !== 'username'} />
    </label>;
  const select = (name: string, key: string, options: { value: string; label: string }[], value: string) =>
    <label>{t('connectors.' + key)}
      <Field kind="select" id={'connector-' + name} ariaLabel={t('connectors.' + key)}
        attrs={{ name }} options={options} defaultValue={value} />
    </label>;
  return <ContactsDialog title={entry?.display_name ?? t('connectors.custom.title')} initialFocus="input"
    onClose={onClose} footer={<>
      <Button label={t('common.cancel')} onClick={onClose} />
      <Button role="primary" label={t(entry ? 'connectors.action.connect' : 'connectors.custom.submit')}
        submitForm="connector-settings" attrs={{ 'data-connector-save': '' }} />
    </>}>
    <form id="connector-settings" className="bot-workspace-form" autoComplete="off" onSubmit={event => {
      event.preventDefault();
      const data = new FormData(event.currentTarget);
      const field = (name: string) => String(data.get(name) ?? '');
      if (!entry) {
        const name = field('name').trim();
        const values = pairs(field('values'), local ? '=' : ':');
        if (!values) return setInvalid(true);
        onSave(name, async () => (await addCustomConnector(name, local
          ? { kind: 'stdio', command: field('command'), args: field('args').split(/\r?\n/).filter(Boolean), env: values }
          : { kind: 'streamable-http', url: field('url'), headers: values })).instance.id);
      } else if (mail) {
        onSave(entry.display_name, async () => (await connectEmail(entry.id, field('address'), field('secret'), enterprise ? {
          host: field('host'), port: Number(field('port')), security: field('security'), username: field('username'),
        } : undefined)).instance.id);
      } else onSave(entry.display_name, async () => (await connectToken(entry.id, field('secret'))).id);
    }}>
      {!entry ? <>
        {input('name', 'custom.name_label')}
        <label>{t('connectors.custom.kind_label')}
          <Field kind="select" id="connector-kind" ariaLabel={t('connectors.custom.kind_label')}
            value={kind} onChange={next => { setKind(next); setInvalid(false); }} options={[
              { value: 'streamable-http', label: t('connectors.custom.kind_http') },
              { value: 'stdio', label: t('connectors.custom.kind_stdio') },
            ]} />
        </label>
        <div className="bot-workspace-form" key={kind}>
          {local ? <>
            <p>{t('connectors.custom.stdio_warning')}</p>
            {input('command', 'custom.command_label')}
            {input('args', 'custom.args_label', '', true)}
          </> : input('url', 'custom.url_label')}
          {input('values', local ? 'custom.env_label' : 'custom.headers_label', '', true)}
        </div>
        {invalid && <p role="alert">{t(local ? 'connectors.custom.bad_env' : 'connectors.custom.bad_headers')}</p>}
      </> : mail ? <>
        {input('address', 'email.address', settings?.address)}
        {enterprise && <>
          <p>{t('connectors.email.server_hint')}</p>
          {input('host', 'email.host', settings?.host)}
          {input('port', 'email.port', String(settings?.port ?? 993))}
          {select('security', 'email.security', [{ value: 'tls', label: 'SSL/TLS' }, { value: 'starttls', label: 'STARTTLS' }], settings?.security ?? 'tls')}
          {input('username', 'email.username', settings?.username)}
        </>}
        {input('secret', enterprise ? 'email.password' : 'email.auth_code')}
      </> : <>
        <p>{t('connectors.interactive_token.prompt')}</p>
        {input('secret', 'interactive_token.field')}
      </>}
    </form>
  </ContactsDialog>;
}

export function ConnectorInstallConfirmation({ cids, t, accountGeneration }: {
  cids: string; t: T; accountGeneration: Account;
}) {
  const [queue, setQueue] = useState<ConnectorInstall[]>([]);
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [generation] = useState(accountGeneration.current);
  const scope: string[] = JSON.parse(cids);
  useEffect(() => window.cogseed?.onPushEvent?.('connectors:install-confirm', raw => {
    const event = connectorInstall.safeParse(raw);
    if (!event.success || accountGeneration.current !== generation || !JSON.parse(cids).includes(event.data.cid)) return;
    setQueue(rows => [...rows, event.data]);
  }), [accountGeneration, cids, generation]);
  const request = queue.find(item => scope.includes(item.cid));
  if (!request || generation !== accountGeneration.current) return null;
  async function answer(item: ConnectorInstall, approved: boolean) {
    if (busy || generation !== accountGeneration.current) return;
    setBusy(true);
    try {
      if (!failed && !(await answerConnectorInstall(item.request_id, approved)).handled) return setFailed(true);
      setQueue(rows => rows.filter(row => row.request_id !== item.request_id));
      setFailed(false);
    } catch { setFailed(true); }
    finally { setBusy(false); }
  }
  return <ContactsDialog alert title={t('connectors.install_confirm.message', undefined, { name: request.display_name })}
    initialFocus="[data-install-decline]" onClose={() => void answer(request, false)} footer={<>
      <Button label={t('connectors.install_confirm.decline')} attrs={{ 'data-install-decline': '' }}
        disabled={busy} onClick={() => void answer(request, false)} />
      <Button label={t('connectors.install_confirm.approve')} role="danger" loading={busy} disabled={failed}
        onClick={() => void answer(request, true)} />
    </>}>
    <pre>{request.summary}</pre>
    {request.kind === 'stdio' && <p>{t('connectors.install_confirm.stdio_warning')}</p>}
    {failed && <p role="alert">{t('rendererNext.connector.failed', undefined, { name: request.display_name })}</p>}
  </ContactsDialog>;
}
