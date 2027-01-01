import { useCallback, useEffect, useRef, useState } from 'react';
import { im, type Instance, type Routing } from '../api/messaging';
import { listSpaces, type SpaceItem } from '../api/spaces';
import type { useI18n } from '../i18n';
import { StatusPill } from './SharedPageParts';
import { ContactsDialog } from './ContactsDialog';
import { Button, Field } from './SharedFormControls';
import { MessagingEditor, platformTitle, type Editor } from './MessagingEditor';
import './messaging.css';

type T = ReturnType<typeof useI18n>['t'];
type Generation = { current: number };
type Removal = { item: Instance; action: 'delete' | 'unbind' };
const scenes = ['default', 'external_send', 'task_approval', 'daily_briefing'] as const;
const online = (item: Instance) => item.hasCredentials && item.enabled && item.status.kind === 'connected';

function Routes({ t, items, config, onSaved }: {
  t: T; items: Instance[]; config: Routing; onSaved: (config: Routing) => void;
}) {
  const [draft, setDraft] = useState(config);
  const [busy, setBusy] = useState<'save' | 'test'>();
  const [feedback, setFeedback] = useState<{ error: boolean; key: string }>();
  const eligible = (scene: string) => items.filter(item => item.hasCredentials &&
    (item.platform === 'feishu_lark' || (['default', 'external_send'].includes(scene) && item.platform === 'wechat_personal')));
  const missing = (scene: string, id?: string | null) => !!id && !eligible(scene).some(item => item.id === id);
  const invalid = missing('default', draft.defaultInstanceId) || Object.entries(draft.routes).some(([key, id]) => missing(key, id));
  const incomplete = items.some(item => item.platform === 'wechat_personal' && item.id === draft.defaultInstanceId) &&
    (!draft.routes.task_approval || !draft.routes.daily_briefing);
  const testTarget = eligible('task_approval').find(item => item.id === (config.routes.task_approval || config.defaultInstanceId));
  const changed = JSON.stringify(config) !== JSON.stringify(draft);

  // A test sends through saved routes only. Explain exactly which prerequisite is missing.
  const testHint = changed ? 'messaging.routing.test_save_first'
    : !testTarget ? 'messaging.routing.test_target'
    : !online(testTarget) ? 'messaging.routing.test_offline'
    : !testTarget.ownerConfigured ? 'messaging.routing.test_owner' : undefined;
  const saveDisabled = !changed || invalid || incomplete;
  const showSavedHint = feedback?.key === 'messaging.routing.saved' && !invalid && !incomplete;

  async function submit(action: 'save' | 'test') {
    setBusy(action);
    setFeedback(undefined);
    try {
      if (action === 'save') {
        const saved = await im.save(draft);
        onSaved(saved.config);
        setDraft(saved.config);
      } else if (testTarget) await im.test(testTarget.id);
      else return;
      setFeedback({ error: false, key: action === 'save' ? 'messaging.routing.saved' : 'touchpoint_settings.delivery.test_approval_sent' });
    } catch {
      setFeedback({ error: true, key: action === 'save' ? 'messaging.routing.save_failed' : 'touchpoint_settings.delivery.test_approval_failed' });
    } finally { setBusy(undefined); }
  }

  return <section className="connection-section">
    <h3>{t('messaging.routing.title')}</h3>
    <small>{t('messaging.routing.subtitle')}</small>
    <div className="im-routes">{scenes.map(scene => {
      const primary = scene === 'default';
      const value = (primary ? draft.defaultInstanceId : draft.routes[scene]) ?? '';
      const label = t(primary ? 'messaging.routing.default' : 'messaging.routing.scene.' + scene);
      return <label key={scene}>{label}
        <Field kind="select" id={'im-route-' + scene} ariaLabel={label} value={value} disabled={!!busy}
          options={[
            { value: '', label: t(primary ? 'messaging.routing.not_selected' : 'messaging.routing.follow_default') },
            ...(missing(scene, value) ? [{ value, label: t('messaging.routing.invalid_instance') }] : []),
            ...eligible(scene).map(item => ({ value: item.id, label: item.displayName + ' · ' + item.id })),
          ]} onChange={id => {
            setFeedback(undefined);
            setDraft(primary ? { ...draft, defaultInstanceId: id || null } :
              { ...draft, routes: { ...draft.routes, [scene]: id || null } });
          }} />
      </label>;
    })}</div>
    <div className="im-actions">
      <Button role="primary" label={t('messaging.routing.save')}
        attrs={{ 'data-im-routes': true, 'aria-describedby': !busy && saveDisabled ? 'im-save-hint' : undefined }}
        loading={busy === 'save'} disabled={!!busy || saveDisabled} onClick={() => void submit('save')} />
      <Button label={t('touchpoint_settings.delivery.test_approval_card')}
        attrs={{ 'data-im-test': true, 'aria-describedby': !busy && testHint ? 'im-test-hint' : undefined }}
        loading={busy === 'test'} disabled={!!busy || !!testHint} onClick={() => void submit('test')} />
    </div>
    {!busy && (saveDisabled || testHint) && <small className="im-routing-hints" aria-live="polite">
      {saveDisabled && <span id="im-save-hint" role={invalid || incomplete ? 'alert' : undefined}>
        {invalid && t('messaging.routing.invalid_warning')}
        {invalid && incomplete && ' '}
        {incomplete && t('messaging.routing.feishu_scene_required')}
        {!invalid && !incomplete && t(showSavedHint ? 'messaging.routing.saved' : 'messaging.routing.unchanged')}
      </span>}
      {testHint && <span id="im-test-hint">{t(testHint)}</span>}
    </small>}
    {feedback && feedback.key !== 'messaging.routing.saved' && <span role={feedback.error ? 'alert' : 'status'}>{t(feedback.key)}</span>}
  </section>;
}

export function MessagingCatalog({ t, accountGeneration }: { t: T; accountGeneration: Generation }) {
  const [catalog, setCatalog] = useState<Awaited<ReturnType<typeof im.catalog>>['catalog']>();
  const [spaces, setSpaces] = useState<SpaceItem[]>([]);
  const [items, setItems] = useState<Instance[]>([]);
  const [routes, setRoutes] = useState<Routing>();
  const [windows, setWindows] = useState<Record<string, string>>({});
  const [editor, setEditor] = useState<Editor>();
  const [removal, setRemoval] = useState<Removal>();
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const [health, setHealth] = useState<{ id: string; status: string }>();
  const [generation] = useState(accountGeneration.current);
  const sequence = useRef(0);
  const refresh = useCallback(async () => {
    if (generation !== accountGeneration.current) return;
    const ticket = ++sequence.current;
    const current = () => ticket === sequence.current && generation === accountGeneration.current;
    try {
      const { instances } = await im.list();
      if (!current()) return;
      setItems(instances);
      const waiting = instances.filter(item => item.platform === 'feishu_lark' && item.enabled && !item.ownerConfigured);
      const deadlines = await Promise.all(waiting.map(async item => [item.id, (await im.owner(item.id)).binding?.expiresAt]));
      if (current()) setWindows(Object.fromEntries(deadlines.filter(([, deadline]) => deadline)));
    } catch { if (current()) setError('messaging.load_failed'); }
  }, [generation, accountGeneration]);
  const load = useCallback(() => {
    setError('');
    void refresh();
    void Promise.all([im.catalog(), listSpaces(), im.routes()]).then(([entry, available, saved]) => {
      if (accountGeneration.current !== generation) return;
      setCatalog(entry.catalog);
      setSpaces(available);
      setRoutes(saved.config);
    }).catch(() => setError('messaging.load_failed'));
  }, [generation, accountGeneration, refresh]);
  useEffect(() => {
    load();
    const stop = window.cogseed?.onPushEvent?.('messaging:instance-status', () => void refresh());
    return () => { sequence.current++; stop?.(); };
  }, [load, refresh]);
  useEffect(() => {
    if (!Object.keys(windows).length) return;
    const timer = window.setTimeout(() => void refresh(), 3000);
    return () => window.clearTimeout(timer);
  }, [windows, refresh]);

  async function perform(item: Instance, action: 'toggle' | 'health' | Removal['action']) {
    if (generation !== accountGeneration.current) return;
    setBusy(item.id);
    setHealth(undefined);
    setError('');
    try {
      if (action === 'health') setHealth({ id: item.id, status: (await im.health(item.id)).status.kind });
      if (action === 'toggle') await im.enable(item.id, !item.enabled);
      if (action === 'delete') await im.remove(item.id);
      if (action === 'unbind') await im.unbind(item.id);
      setRemoval(undefined);
    } catch { setError('messaging.' + (action === 'toggle' ? 'update' : action) + '_failed'); }
    finally { await refresh(); setBusy(''); }
  }

  return <section className="plugin-page im-page" data-im-page>
    <header className="plugin-header">
      <h2>{t('messaging.catalog.page_title')}</h2>
      <Button label={t('common.refresh')} icon="refresh" size="sm" onClick={load} disabled={!!busy} />
    </header>
    {error && !removal && <p role="alert">{t(error)}</p>}
    {!catalog && !error && <p role="status">{t('touchpoint_settings.template.loading')}</p>}
    {catalog && <>
      <section className="connection-section">
        <h3>{t('messaging.catalog_title')}</h3>
        <div className="im-actions">{catalog.map(item => <Button key={item.platform}
          attrs={{ 'data-im-add': item.platform }} label={platformTitle(t, item.platform)}
          disabled={!!busy || !item.available} onClick={() => setEditor(item)} />)}</div>
      </section>
      <section className="connection-section">
        <h3>{t('messaging.instances')}</h3>
        {!items.length && <small>{t('messaging.no_instances')}</small>}
        {items.map(item => {
          const { workspace } = item;
          const space = workspace.type === 'space' ? spaces.find(s => s.space_id === workspace.spaceId) : undefined;
          const missing = workspace.type === 'space' && !space;
          const blocked = item.platform === 'wechat_personal' && !item.enabled &&
            items.some(other => other.platform === item.platform && other.enabled);
          const state = !item.hasCredentials ? 'unbound' : !item.enabled ? 'disabled' : item.status.kind;
          const remove = (action: Removal['action']) => { setError(''); setRemoval({ action, item }); };
          return <article className="plugin-detail im-content" data-im-item={item.id} key={item.id}>
            <div className="plugin-detail-head">
              <strong>{item.displayName} · {item.id}</strong>
              <StatusPill tone={online(item) ? 'success' : state === 'error' || state === 'unbound' ? 'attention' : 'neutral'}
                label={t('messaging.status.' + state)} />
            </div>
            <small>{platformTitle(t, item.platform)} · {missing ? t('messaging.missingSpace') :
              space?.name ?? t(workspace.type === 'default' ? 'messaging.workspace_default' : 'messaging.unscoped')}
              {item.ownerConfigured && <> · {item.ownerLabel || item.ownerMaskedId || t('messaging.owner_configured')}</>}</small>
            {blocked && <span>{t('messaging.instance.wechat_single_active')}</span>}
            {windows[item.id] && <small>{t('messaging.owner_bind_hint')} {t('messaging.feishu_qr.expires_at', undefined,
              { time: new Date(windows[item.id]).toLocaleTimeString() })}</small>}
            <div className="im-actions">
              <Button size="sm" attrs={{ 'data-im-edit': true }} label={t('common.edit')} disabled={!!busy}
                onClick={() => setEditor({ platform: item.platform, instance: item })} />
              <Button size="sm" attrs={{ 'data-im-toggle': true }} disabled={!!busy || blocked || (!item.enabled && (missing || !item.hasCredentials))}
                label={t(item.enabled ? 'rendererNext.connections.disable' : 'rendererNext.connections.enable')}
                onClick={() => void perform(item, 'toggle')} />
              <Button size="sm" attrs={{ 'data-im-health': true }} label={t('messaging.health_check')}
                disabled={!!busy || !item.hasCredentials} onClick={() => void perform(item, 'health')} />
              <Button size="sm" attrs={{ 'data-im-unbind': true }} disabled={!!busy || !item.hasCredentials}
                label={t('messaging.unbind')} onClick={() => remove('unbind')} />
              <Button role="danger" size="sm" attrs={{ 'data-im-delete': true }} label={t('messaging.delete')}
                disabled={!!busy} onClick={() => remove('delete')} />
            </div>
            {busy === item.id && <small role="status">{t('rendererNext.connections.toggling')}</small>}
            {health?.id === item.id && <small role="status">{t('messaging.health_check')} · {t('messaging.status.' + health.status)}</small>}
          </article>;
        })}
      </section>
      {routes && <Routes t={t} items={items} config={routes} onSaved={setRoutes} />}
    </>}
    {editor && <MessagingEditor t={t} editor={editor} spaces={spaces} accountGeneration={accountGeneration}
      onClose={() => { setEditor(undefined); void refresh(); }} />}
    {removal && <ContactsDialog title={t('messaging.' + removal.action)} alert initialFocus="[data-im-back]"
      description={t('messaging.' + removal.action + '_confirm')} onClose={() => { if (!busy) setRemoval(undefined); }}
      footer={<>
        <Button attrs={{ 'data-im-back': true }} label={t('common.cancel')} disabled={!!busy} onClick={() => setRemoval(undefined)} />
        <Button attrs={{ 'data-im-confirm': removal.action }} role="danger" label={t('messaging.' + removal.action)}
          loading={!!busy} onClick={() => void perform(removal.item, removal.action)} />
      </>}>
      <strong>{removal.item.displayName} · {removal.item.id}</strong>
      {error && <span role="alert">{t(error)}</span>}
    </ContactsDialog>}
  </section>;
}
