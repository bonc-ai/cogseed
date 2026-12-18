import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import qrcode from '../../../renderer/vendor/qrcode-generator/qrcode.js';
import { im, type Instance, type Platform, type Qr, type Registration } from '../api/messaging';
import type { SpaceItem } from '../api/spaces';
import type { useI18n } from '../i18n';
import { ContactsDialog } from './ContactsDialog';
import { Button, Checkbox, Field } from './SharedFormControls';

type T = ReturnType<typeof useI18n>['t'];
export type Editor = { platform: Platform; instance?: Instance };
const terminal = new Set(['completed', 'expired', 'denied', 'cancelled', 'failed', 'blocked', 'verification_required']);
const splitIds = (input: string) => input.split(/[,，\s]+/).filter(Boolean);
const platformKeys = { telegram: 'telegram', feishu_lark: 'feishu', wecom: 'wecom', wechat_personal: 'wechat' } as const;

export function platformTitle(t: T, platform: Platform) {
  return t('messaging.platform.' + platformKeys[platform]);
}

function QrImage({ url, label, failed }: { url: string; label: string; failed: string }) {
  // Generate locally. Never load an authorization URL as a remote image.
  const image = useMemo(() => {
    try {
      const code = qrcode(0, 'M');
      code.addData(url);
      code.make();
      return code.createDataURL(5);
    } catch { return null; }
  }, [url]);
  return image ? <img className="im-qr" src={image} alt={label} /> : <span role="alert">{failed}</span>;
}

export function MessagingEditor({ t, editor, spaces, accountGeneration, onClose }: {
  t: T; editor: Editor; spaces: SpaceItem[]; accountGeneration: { current: number }; onClose: () => void;
}) {
  const { instance, platform } = editor;
  const isFeishu = platform === 'feishu_lark';
  const isWechat = platform === 'wechat_personal';
  const [name, setName] = useState(instance?.displayName ?? platformTitle(t, platform));
  const [brand, setBrand] = useState<string>(instance?.feishuTenantBrand || 'feishu');
  const [owner, setOwner] = useState('');
  const [publicId, setPublicId] = useState('');
  const [secret, setSecret] = useState('');
  const [users, setUsers] = useState(instance?.policy.allowUserIds.join(', ') ?? '');
  const [groups, setGroups] = useState(instance?.policy.allowGroupIds.join(', ') ?? '');
  const [mentions, setMentions] = useState(instance?.policy.requireMentionInGroups ?? true);
  const [mode, setMode] = useState<string>(instance?.policy.replyMode ?? 'every_message');
  const [response, setResponse] = useState<string>(instance?.responseMode ?? 'text');
  const [scope, setScope] = useState(instance?.workspace.type === 'space' ? 'space:' + instance.workspace.spaceId
    : instance?.workspace.type || 'all');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [flow, setFlow] = useState<Registration>();
  const popup = useRef<Window | null>(null);
  const active = useRef(true);
  const [generation] = useState(accountGeneration.current);
  const current = () => active.current && accountGeneration.current === generation;
  const draftId = useRef(instance?.id);
  const qr = platformKeys[platform];
  const pending = useRef<{ kind: Qr; id: string } | null>(null);
  const signing = useRef(false);
  const canScan = !instance?.hasCredentials && (isFeishu || (!instance && qr !== 'telegram'));
  const canSave = isWechat ? !!instance : !!instance?.hasCredentials ||
    (!!secret.trim() && (platform === 'telegram' || !!publicId.trim()));
  const scopes = [
    ...(instance?.workspace.type === 'default' ? [{ value: 'default', label: t('messaging.workspace_default') }] : []),
    { value: 'all', label: t('messaging.unscoped') },
    ...spaces.map(s => ({ value: 'space:' + s.space_id, label: s.name })),
  ];
  const invalidScope = !scopes.some(s => s.value === scope);
  const valid = !invalidScope && !!name.trim();
  const workspace = scope.startsWith('space:') ? { type: 'space', spaceId: scope.slice(6) } : { type: scope };
  const details = {
    platform, displayName: name.trim(), workspace,
    ...(isFeishu ? { feishuTenantBrand: brand } : {}),
    ...(!isWechat ? { policy: { allowUserIds: splitIds(users), allowGroupIds: splitIds(groups),
      replyMode: mode, requireMentionInGroups: mentions } } : {}),
  };

  function closePopup() {
    popup.current?.close();
    popup.current = null;
  }
  function cancelFlow() {
    const issued = pending.current;
    pending.current = null;
    closePopup();
    if (issued) return im.cancel(issued.kind, issued.id);
  }
  useLayoutEffect(() => {
    active.current = true;
    return () => {
      active.current = false;
      void cancelFlow()?.catch(() => undefined);
    };
  }, []);

  async function save() {
    setBusy(true);
    setError('');
    try {
      const credentials = platform === 'telegram' ? { botToken: secret }
        : isFeishu ? { appId: publicId, appSecret: secret } : { wecomBotId: publicId, wecomBotSecret: secret };
      const payload = {
        ...details, ...(secret ? { secret: credentials } : {}),
        ...(isFeishu && owner.trim() ? { ownerExternalUserId: owner.trim() } : {}),
        ...(isFeishu && instance ? { responseMode: response } : {}),
      };
      if (draftId.current) await im.update(draftId.current, payload);
      else await im.create(payload);
      if (current()) onClose();
    } catch {
      if (current()) setError('messaging.save_failed');
    } finally { if (current()) setBusy(false); }
  }

  function accept(next: Registration) {
    if (!current() || pending.current?.id !== next.flowId) return;
    if (terminal.has(next.state)) {
      pending.current = null;
      closePopup();
      if (next.state === 'completed') return onClose();
    }
    setFlow(next);
    setBusy(false);
  }

  async function start(kind: Qr) {
    setError('');
    setBusy(true);
    setSecret('');
    setPublicId('');
    try {
      if (kind === 'feishu') {
        if (draftId.current) await im.update(draftId.current, details);
        else draftId.current = (await im.draft(details)).instance.id;
        if (!current()) return;
      }
      const { registration } = await im.start(kind, kind === 'feishu' ? { instanceId: draftId.current } : details);
      pending.current = { kind, id: registration.flowId };
      if (!current()) { await cancelFlow(); return; }
      if (kind === 'wecom' && !terminal.has(registration.state)) {
        if (registration.authUrl !== 'https://work.weixin.qq.com/ai/qc/gen') throw new Error('unexpected authorization page');
        popup.current = window.open(registration.authUrl, '_blank', 'width=520,height=650,popup=yes');
        if (!popup.current) throw new Error('popup blocked');
      }
      accept(registration);
    } catch {
      void cancelFlow()?.catch(() => undefined);
      if (current()) {
        setBusy(false);
        setError('messaging.' + kind + '_qr.start_failed');
      }
    }
  }

  useEffect(() => {
    if (!flow || terminal.has(flow.state) || qr === 'telegram') return;
    const { flowId } = flow;
    let disposed = false;
    const failure = (key: string) => {
      if (!current() || pending.current?.id !== flowId) return;
      void cancelFlow()?.catch(() => undefined);
      setFlow(undefined);
      setBusy(false);
      setError(key);
    };
    function receive(event: MessageEvent) {
      if (qr !== 'wecom' || !current() || !popup.current || event.source !== popup.current ||
        event.origin !== 'https://work.weixin.qq.com' || signing.current || pending.current?.id !== flowId) return;
      const data = event.data;
      if (data?.type !== 'AUTH_SUCCESS' || typeof data.wecomBotId !== 'string' || typeof data.wecomBotSecret !== 'string') return;
      signing.current = true;
      setBusy(true);
      void im.complete(flowId, data.wecomBotId, data.wecomBotSecret)
        .then(result => accept(result.registration), () => failure('messaging.wecom_qr.complete_failed'))
        .finally(() => { signing.current = false; });
    }
    window.addEventListener('message', receive);
    const timer = window.setTimeout(async () => {
      if (!current() || signing.current || pending.current?.id !== flowId) return;
      if (popup.current?.closed) return failure('messaging.wecom_qr.popup_closed');
      try {
        const result = await im.poll(qr, flowId);
        if (!disposed && !signing.current) accept(result.registration);
      } catch {
        if (!disposed && !signing.current) failure('messaging.' + qr + '_qr.poll_failed');
      }
    }, 1000);
    return () => {
      disposed = true;
      window.removeEventListener('message', receive);
      window.clearTimeout(timer);
    };
  }, [flow, qr]);

  const button = <Button label={t('common.cancel')} attrs={{ 'data-im-close': true }}
    disabled={busy && !flow} onClick={onClose} />;
  if (flow) return <ContactsDialog title={t('messaging.' + qr + '_qr.title')} onClose={onClose} initialFocus="[data-im-close]"
    footer={<>{button}{terminal.has(flow.state) &&
      <Button label={t('messaging.' + qr + '_qr.retry')} onClick={() => setFlow(undefined)} />}</>}>
    <p role="status" data-im-qr-state={flow.state}>{t('messaging.' + qr + '_qr.status_' + flow.state)}</p>
    {!terminal.has(flow.state) && flow.qrUrl && <QrImage url={flow.qrUrl} label={t('messaging.' + qr + '_qr.qr_alt')}
      failed={t('messaging.' + qr + '_qr.qr_unavailable')} />}
    {flow.expiresAt && <small>{t('messaging.feishu_qr.expires_at', undefined, { time: new Date(flow.expiresAt).toLocaleTimeString() })}</small>}
  </ContactsDialog>;

  return <ContactsDialog title={platformTitle(t, platform)} onClose={() => { if (!busy) onClose(); }} initialFocus="#im-name"
    footer={<>{button}
      {canScan && qr !== 'telegram' && <Button attrs={{ 'data-im-scan': true }} label={t('messaging.' + qr + '_qr.start')}
        disabled={!valid} loading={busy} onClick={() => void start(qr)} />}
      {(!isWechat || instance) && <Button role="primary" attrs={{ 'data-im-save': true }} label={t('messaging.save')}
        disabled={!valid || !canSave} loading={busy} onClick={() => void save()} />}
    </>}>
    <fieldset className="im-fields" disabled={busy}>
      <label>{t('messaging.name')}<Field id="im-name" required value={name} onChange={setName} attrs={{ maxlength: 120 }} /></label>
      <label>{t('messaging.workspace_title')}
        <Field id="im-scope" ariaLabel={t('messaging.workspace_title')} kind="select" value={scope} onChange={setScope}
          options={invalidScope ? [{ value: scope, label: t('messaging.missingSpace') }, ...scopes] : scopes} /></label>
      {isWechat && <small>{t('messaging.instance.wechat_single_active')}</small>}
      {isFeishu && <label>{t('messaging.platform.feishu')}
        <Field id="im-brand" ariaLabel={t('messaging.platform.feishu')} disabled={instance?.hasCredentials} kind="select"
          options={['feishu', 'lark'].map(value => ({ value, label: t('messaging.channel.' + value + '.title') }))}
          value={brand} onChange={setBrand} /></label>}
      {!instance?.hasCredentials && !isWechat && <>
        {platform !== 'telegram' && <label>{t(isFeishu ? 'messaging.feishu_app_id' : 'messaging.wecom_bot_id')}
          <Field id="im-public-id" value={publicId} onChange={setPublicId} attrs={{ autocomplete: 'off' }} /></label>}
        <label>{t(isFeishu ? 'messaging.feishu_app_secret' : platform === 'wecom' ? 'messaging.wecom_bot_secret' : 'messaging.telegram_token')}
          <Field id="im-secret" type="password" value={secret} onChange={setSecret} attrs={{ autocomplete: 'new-password' }} /></label>
      </>}
      {isFeishu && <label>{t('messaging.owner_open_id')}
        <Field id="im-owner" value={owner} onChange={setOwner} placeholder={instance?.ownerMaskedId || instance?.ownerLabel}
          attrs={{ autocomplete: 'off' }} /></label>}
      {!isWechat && <>
        <label>{t('messaging.allow_users')}<Field id="im-users" value={users} onChange={setUsers}
          placeholder={t('messaging.allow_users_placeholder')} /></label>
        <label>{t('messaging.allow_groups')}<Field id="im-groups" value={groups} onChange={setGroups}
          placeholder={t('messaging.allow_groups_placeholder')} /></label>
        <label>{t('messaging.reply_mode')}<Field id="im-reply" kind="select" ariaLabel={t('messaging.reply_mode')}
          options={['every_message', 'mentions_only', 'commands_only'].map((value, i) =>
            ({ value, label: t(['messaging.reply_every', 'messaging.reply_mentions', 'messaging.reply_commands'][i]) }))}
          value={mode} onChange={setMode} /></label>
        <label className="im-check"><Checkbox id="im-mentions" label={t('messaging.require_mention')} value={mentions} onChange={setMentions} />
          {t('messaging.require_mention')}</label>
      </>}
      {isFeishu && instance?.hasCredentials && <label>{t('messaging.response_title')}
        <Field id="im-response" kind="select" ariaLabel={t('messaging.response_title')}
          options={['text', 'streaming_card'].map(value => ({ value, label: t('messaging.response_' + value) }))}
          value={response} onChange={setResponse} /></label>}
    </fieldset>
    {error && <div role="alert">{t(error)}</div>}
  </ContactsDialog>;
}
