import { useEffect, useRef, useState } from 'react';
import type { RemoteAgentNode } from '../api/externalAgents';
import { confirmService, importServiceReceipt, previewService, readServiceOptions, summaryCapability,
  type ServiceOptions, type ServicePreview, type ServiceReceipt, type ServiceSelection } from '../api/remoteService';
import type { useI18n } from '../i18n';
import { ContactsDialog } from './ContactsDialog';
import { Button, Field } from './SharedFormControls';
import { remoteServiceErrorKey, servicePreviewMatches } from './remoteServicePreview';

const actions = { pair: 'pair', grant: 'grant', import: 'import_receipt' } as const;
type Action = keyof typeof actions;


export function RemoteServiceDialog({ node, t, accountGeneration, onClose }: {
  node: RemoteAgentNode;
  t: ReturnType<typeof useI18n>['t'];
  accountGeneration: { current: number };
  onClose: () => void;
}) {
  const [action, setAction] = useState<Action>();
  const [options, setOptions] = useState<ServiceOptions>();
  const [preview, setPreview] = useState<ServicePreview>();
  const [receipt, setReceipt] = useState<ServiceReceipt>();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [writing, setWriting] = useState(false);
  const form = useRef<HTMLFormElement>(null);
  const account = useRef(accountGeneration.current);
  const active = useRef(true);
  const locked = useRef(false);
  const revision = useRef(0);
  const text = (key: string) => t(`remote_service.${key}`);
  const current = () => active.current && account.current === accountGeneration.current;
  useEffect(() => {
    active.current = true;
    return () => { active.current = false; };
  }, []);

  function close() {
    if (writing) return;
    active.current = false;
    onClose();
  }

  async function open(mode: Action) {
    if (!current() || locked.current) return;
    locked.current = true;
    setAction(mode);
    try {
      const result = await readServiceOptions(node.id);
      if (!current()) return;
      const pins = result.pins.filter(pin => pin.endpoint === node.endpoint
        && (!node.expected_identity || pin.applicationId === node.expected_identity));
      if (mode === 'pair' && !result.contacts.length) return setError('contact_required');
      if (mode !== 'pair' && !pins.length) return setError('scope_required');
      if (mode === 'grant' && (!result.agents.length || !result.capabilities.includes(summaryCapability))) return setError('scope_required');
      if (mode === 'grant' && !result.workspaces.length) return setError('workspace_error');
      setOptions({ ...result, pins });
    } catch (cause) {
      if (current()) setError(remoteServiceErrorKey(cause));
    } finally {
      locked.current = false;
    }
  }

  function invalidate() {
    revision.current++;
    setPreview(undefined);
    setError('');
  }

  async function submit() {
    if (!current() || locked.current || !form.current?.reportValidity() || !options) return;
    const fields = new FormData(form.current);
    const read = (name: string) => String(fields.get(name) || '').trim();
    const generation = revision.current;
    locked.current = true;
    setBusy(true);
    setError('');
    try {
      const pin = options.pins.find(item => item.id === read('pinId'));
      if (action !== 'pair' && !pin) throw new Error('service_pin_changed');
      if (action === 'pair' && !options.contacts.some(item => item.accountId === read('account'))) {
        throw new Error('service_contact_required');
      }
      if (action === 'grant') {
        if (!options.agents.some(item => item.agentId === read('target'))) throw new Error('service_target_invalid');
        if (!options.workspaces.some(item => item.workspaceRoot === read('workspace'))) throw new Error('service_workspace_invalid');
      }
      if (action === 'import') {
        setWriting(true);
        const result = await importServiceReceipt(read('pinId'), JSON.parse(read('receipt')));
        if (current()) setReceipt(result);
        return;
      }
      const selection: ServiceSelection = action === 'pair'
        ? { remoteNodeId: node.id, peerAccountId: read('account'), peerBotId: read('bot'),
          applicationId: read('application'), publicKey: read('key') }
        : { pinId: read('pinId'), targetBotId: read('target'), capability: summaryCapability,
          workspace: read('workspace'), expiresAt: read('expiry') };
      const matches = (value: ServicePreview) => servicePreviewMatches(value, selection, node, pin, read('workspace'));
      if (!preview) {
        const result = await previewService(selection);
        if (!current() || revision.current !== generation) return;
        if (!matches(result)) throw new Error('service_preview_changed');
        setPreview(result);
        return;
      }
      if (!matches(preview)) throw new Error('service_preview_changed');
      setWriting(true);
      const result = await confirmService(selection, preview.snapshot);
      if (!current()) return;
      if (result) setReceipt(result);
      else onClose();
    } catch (cause) {
      if (current()) {
        setPreview(undefined);
        setError(remoteServiceErrorKey(cause));
      }
    } finally {
      locked.current = false;
      if (current()) { setBusy(false); setWriting(false); }
    }
  }

  const pick = (id: string, name: string, key: string, choices: { value: string; label: string }[]) =>
    <label>{text(key)}<Field id={id} kind="select" required disabled={busy} ariaLabel={text(key)} attrs={{ name }}
      options={[{ value: '', label: text('choose') }, ...choices]} /></label>;
  const pins = options?.pins.map(p => ({ value: p.id, label: `${p.accountId} / ${p.botId} · ${p.id}` })) ?? [];
  const submitKey = action === 'import' ? 'import_receipt' : preview ? 'confirm' : 'preview';
  return <ContactsDialog title={action ? text(actions[action]) : node.label} description={node.endpoint}
    initialFocus="[data-service-cancel]" onClose={close} footer={<>
      <Button label={receipt ? t('common.done') : t('common.cancel')} disabled={writing} onClick={close}
        attrs={{ 'data-service-cancel': '' }} />
      {options && !receipt && <Button label={text(submitKey)} loading={busy} onClick={() => void submit()}
        attrs={{ 'data-service-submit': '' }} role="primary" />}
    </>}>
    {!action && <div className="external-agent-form">
      <p>{text('connection_only')}</p>
      {(Object.keys(actions) as Action[]).map(mode => <Button key={mode} label={text(actions[mode])}
        attrs={{ 'data-remote-service-action': mode }} onClick={() => void open(mode)} />)}
    </div>}
    {action && !options && !error && <p role="status">{text('loading')}</p>}
    {error && <p role="alert">{text(error)}</p>}
    {receipt && <div className="external-agent-summary" role="status">
      <p>{text('receipt_saved')}</p>
      <strong>{text('grant_id')}</strong>{receipt.grantId}
      <strong>{text('scope_digest')}</strong>{receipt.scopeDigest}
      {receipt.receipt != null && <label>{text('signed_receipt')}<Field id="service-signed-receipt" readOnly
        kind="textarea" defaultValue={JSON.stringify(receipt.receipt, null, 2)} /></label>}
    </div>}
    {options && !receipt && <form className="external-agent-form" ref={form} onSubmit={event => event.preventDefault()}
      onInput={invalidate} onChange={invalidate}>
      {action === 'pair' && <>
        {pick('service-account', 'account', 'peer_account', options.contacts.map(c => ({ value: c.accountId, label: `${c.name} (${c.accountId})` })))}
        <label>{text('peer_bot')}<Field id="service-peer-bot" attrs={{ name: 'bot' }} required disabled={busy} /></label>
        <label>{text('application')}<Field id="service-application" attrs={{ name: 'application' }} required disabled={busy} defaultValue={node.expected_identity} /></label>
        <label>{text('public_key')}<Field id="service-public-key" attrs={{ name: 'key', maxlength: 16384 }} kind="textarea" required disabled={busy} /></label>
      </>}
      {action === 'grant' && <>
        {pick('service-pin', 'pinId', 'caller', pins)}
        {pick('service-target', 'target', 'target', options.agents.map(a => ({ value: a.agentId, label: `${a.name} (${a.agentId})` })))}
        {pick('service-workspace', 'workspace', 'workspace', options.workspaces.map(w => ({ value: w.workspaceRoot, label: `${w.name} · ${w.workspaceRoot}` })))}
        <label>{text('expiry')}<Field id="service-expiry" attrs={{ name: 'expiry' }} required disabled={busy} placeholder="YYYY-MM-DDTHH:mm:ssZ" /></label>
        <p>{text('capability')}</p>
      </>}
      {action === 'import' && <>
        {pick('service-receipt-pin', 'pinId', 'caller', pins)}
        <label>{text('signed_receipt')}<Field id="service-receipt-json" kind="textarea" required disabled={busy} attrs={{ name: 'receipt', maxlength: 32768 }} /></label>
        <p>{text('import_hint')}</p>
      </>}
      {preview && <div data-service-preview role="status" className="external-agent-summary">
        {'publicKeyFingerprint' in preview ? <>
          <strong>{preview.peerAccountId} / {preview.peerBotId}</strong>
          <span>{preview.applicationId} · {preview.endpoint}</span><span>{preview.publicKeyFingerprint}</span>
        </> : <>
          <strong>{preview.callerAccountId} / {preview.callerBotId} · {preview.pinId}</strong>
          <span>{preview.targetName} ({preview.targetBotId})</span><span>{text('capability')}</span>
          <span>{preview.workspaceRoot}</span><span>{preview.expiresAt}</span><span>{preview.scopeDigest}</span>
        </>}
      </div>}
    </form>}
  </ContactsDialog>;
}
