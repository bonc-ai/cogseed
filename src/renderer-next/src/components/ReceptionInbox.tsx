import { useCallback, useEffect, useRef, useState } from 'react';
import {
  confirmReception, declineReception, listPendingReceptions, previewReception, readReceptionSetup,
  type PendingReception, type ReceptionPreview, type ReceptionSetup, type ReceptionSelection,
} from '../api/a2aReception';
import type { useI18n } from '../i18n';
import { receptionErrorText, receptionRelayNeedsRefresh } from './receptionState';
import { ContactsDialog } from './ContactsDialog';
import { Button, Field } from './SharedFormControls';

type T = ReturnType<typeof useI18n>['t'];

export function ReceptionConfirmDialog({ row, t, accountGeneration, onClose, onConfirmed }: {
  row: PendingReception; t: T; accountGeneration: { current: number }; onClose: () => void; onConfirmed: () => void;
}) {
  const [setup, setSetup] = useState<ReceptionSetup | null>(null);
  const [spaceChoice, setSpaceChoice] = useState('');
  const [workspace, setWorkspace] = useState('');
  const [assistant, setAssistant] = useState(row.defaultAgentId ?? '');
  const [result, setResult] = useState<ReceptionPreview | null>(null);
  const [previewBusy, setPreviewBusy] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const revision = useRef(0);
  const mounted = useRef(false);

  const selection = (): ReceptionSelection => spaceChoice === 'custom'
    ? { workspace: workspace.trim() } : spaceChoice ? { spaceId: spaceChoice } : {};

  useEffect(() => {
    mounted.current = true;
    const account = accountGeneration.current;
    void readReceptionSetup().then(next => {
      if (mounted.current && account === accountGeneration.current) setSetup(next);
    }).catch(cause => {
      if (mounted.current && account === accountGeneration.current) setError(receptionErrorText(cause, t));
    });
    return () => { mounted.current = false; revision.current += 1; };
  }, [accountGeneration, t]);

  useEffect(() => {
    if (!setup) return;
    if (spaceChoice === 'custom' && !workspace.trim()) { setResult(null); return; }
    const serial = ++revision.current;
    const account = accountGeneration.current;
    setPreviewBusy(true);
    setError('');
    void previewReception(row.conversationId, selection()).then(next => {
      if (!mounted.current || serial !== revision.current || account !== accountGeneration.current) return;
      setResult(next);
      if ('error' in next) setError(receptionErrorText(next.error, t));
    }).catch(cause => {
      if (mounted.current && serial === revision.current && account === accountGeneration.current) {
        setResult(null);
        setError(receptionErrorText(cause, t));
      }
    }).finally(() => {
      if (mounted.current && serial === revision.current && account === accountGeneration.current) setPreviewBusy(false);
    });
  }, [accountGeneration, row.conversationId, setup, spaceChoice, t, workspace]);

  async function submit() {
    if (busy || !result || !('preview' in result)) return;
    const account = accountGeneration.current;
    setBusy(true);
    setError('');
    try {
      const outcome = await confirmReception({
        conversationId: row.conversationId, expectedMessageId: row.messageId,
        expectedPreview: result.preview.snapshot, ...selection(),
        ...(assistant ? { assistantAgentId: assistant } : {}),
      });
      if (!mounted.current || account !== accountGeneration.current) return;
      if (outcome.confirmed) onConfirmed();
      else setError(receptionErrorText(outcome.error, t));
    } catch (cause) {
      if (mounted.current && account === accountGeneration.current) setError(receptionErrorText(cause, t));
    } finally {
      if (mounted.current && account === accountGeneration.current) setBusy(false);
    }
  }

  const preview = result && 'preview' in result ? result.preview : null;
  return <ContactsDialog title={t('a2a.reception.modal_title', '确认接待')} description={row.text}
    initialFocus="[data-a2a-reception-assistant]" onClose={() => { if (!busy) onClose(); }} busy={busy}
    footer={<>
      <Button label={t('a2a.reception.cancel', '取消')} disabled={busy} onClick={onClose}
        attrs={{ 'data-a2a-reception-cancel': '' }} />
      <Button role="primary" label={busy ? t('a2a.reception.busy', '正在开始…') : t('a2a.reception.submit', '开始接待')}
        loading={busy} disabled={busy || previewBusy || !preview || Boolean(error)}
        attrs={{ 'data-a2a-reception-submit': '' }} onClick={() => void submit()} />
    </>}>
    <div className="external-agent-form">
      {!setup && !error && <p role="status">{t('common.loading', '正在加载…')}</p>}
      {setup && <>
        <label>{t('a2a.reception.assistant', '由谁接待')}
          <Field id="a2a-reception-assistant" kind="select" ariaLabel={t('a2a.reception.assistant', '由谁接待')}
            value={assistant} onChange={setAssistant} disabled={busy}
            attrs={{ 'data-a2a-reception-input': 'assistant' }}
            options={[{ value: '', label: t('a2a.reception.assistant_default', 'CogSeed 助理（默认）') },
              ...setup.agents.map(agent => ({ value: agent.agent_id, label: agent.name }))]} />
        </label>
        <p className="plugin-meta">{t('a2a.reception.assistant_hint', '只有本机 Agent 可以接待；外部 CLI Agent 不会接访。')}</p>
        <label>{t('a2a.reception.workspace', '接待范围（工作区）')}
          <Field id="a2a-reception-space" kind="select" ariaLabel={t('a2a.reception.workspace', '接待范围（工作区）')}
            value={spaceChoice} onChange={setSpaceChoice} disabled={busy}
            attrs={{ 'data-a2a-reception-input': 'space' }}
            options={[{ value: '', label: t('a2a.reception.workspace_default', '默认工作区') },
              ...setup.spaces.map(space => ({ value: space.space_id, label: space.name })),
              { value: 'custom', label: t('a2a.reception.workspace_custom', '自定义目录…') }]} />
        </label>
        <p className="plugin-meta">{t('a2a.reception.workspace_hint', '确认本次接待使用的目录；写入和执行仍需逐次批准。')}</p>
        {spaceChoice === 'custom' && <label>{t('a2a.reception.workspace_path', '目录路径')}
          <Field id="a2a-reception-path" value={workspace} onChange={setWorkspace} disabled={busy}
            attrs={{ 'data-a2a-reception-input': 'workspace' }} />
        </label>}
        {previewBusy && <p role="status">{t('a2a.reception.workspace', '接待范围（工作区）')}…</p>}
        {preview && <div data-a2a-reception-preview={preview.snapshot}>
          <p className="plugin-meta">{t('a2a.reception.workspace_resolved', '本次接待目录')}</p>
          <code>{preview.root}</code>
        </div>}
        {!preview && row.workspacePreview && <p className="plugin-meta" data-a2a-reception-preview-default>{row.workspacePreview}</p>}
      </>}
      {error && <p className="plugin-install-error" role="alert" data-a2a-reception-error>{error}</p>}
    </div>
  </ContactsDialog>;
}

/** Pending inbound receptions survive restart via the host's projection. The
 * row identity is the real messageId; a stale or replaced row can never confirm
 * another question. */
export function ReceptionInbox({ t, accountGeneration }: { t: T; accountGeneration: { current: number } }) {
  const [rows, setRows] = useState<PendingReception[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState('');
  const [confirming, setConfirming] = useState<PendingReception | null>(null);
  const request = useRef(0);
  const mounted = useRef(false);

  const load = useCallback(async () => {
    const serial = ++request.current;
    const account = accountGeneration.current;
    try {
      const pending = await listPendingReceptions();
      if (!mounted.current || serial !== request.current || account !== accountGeneration.current) return;
      setRows(pending.filter(row => row.conversationId && row.messageId));
      setError('');
    } catch {
      if (mounted.current && serial === request.current && account === accountGeneration.current) {
        setError(t('a2a.reception.confirm_failed', '没能开始接待，请重试。'));
      }
    } finally {
      if (mounted.current && serial === request.current && account === accountGeneration.current) setLoading(false);
    }
  }, [accountGeneration, t]);

  useEffect(() => {
    mounted.current = true;
    void load();
    const off = window.cogseed?.onPushEvent?.('a2a:relay', (event) => {
      if (receptionRelayNeedsRefresh(event?.type)) void load();
    });
    // A pending row has a server-side ten-minute deadline; if its terminal push
    // was missed, a low-frequency reload still removes the stale row.
    const timer = window.setInterval(() => { void load(); }, 30_000);
    return () => {
      mounted.current = false;
      request.current += 1;
      window.clearInterval(timer);
      off?.();
    };
  }, [load]);

  async function decline(row: PendingReception) {
    if (busy) return;
    const account = accountGeneration.current;
    setBusy(row.messageId);
    setError('');
    try {
      const result = await declineReception(row.conversationId, row.messageId);
      if (!mounted.current || account !== accountGeneration.current) return;
      if (!result.declined) setError(receptionErrorText(result.error, t));
      await load();
    } catch (cause) {
      if (mounted.current && account === accountGeneration.current) setError(receptionErrorText(cause, t));
      await load();
    } finally {
      if (mounted.current && account === accountGeneration.current) setBusy('');
    }
  }

  if (!rows.length && !loading && !error) return null;
  return <section className="run-center-section" data-a2a-reception-inbox aria-label={t('a2a.reception.title', '待确认来访')}>
    <h3>{t('a2a.reception.title', '待确认来访')}</h3>
    {loading && !rows.length && <p className="state-row" role="status">{t('common.loading', '正在加载…')}</p>}
    {error && <p className="plugin-install-error" role="alert" data-a2a-reception-inbox-error>{error}</p>}
    {rows.map(row => <article key={row.messageId} className="run-center-section" data-a2a-reception={row.messageId}>
      <div className="plugin-meta">
        <strong>{row.fromName || row.peerName || row.fromAccount}</strong>
        {' · '}{t('a2a.reception.awaiting', '等你确认是否接待')}
      </div>
      <p>{row.text}</p>
      {row.workspacePreview && <p className="plugin-meta"><code>{row.workspacePreview}</code></p>}
      <div className="run-center-actions">
        <Button size="sm" role="primary" label={t('a2a.reception.confirm', '确认接待')} disabled={Boolean(busy)}
          attrs={{ 'data-relay-confirm': row.messageId, 'data-a2a-reception-action': 'confirm' }}
          onClick={() => setConfirming(row)} />
        <Button size="sm" role="danger" label={t('a2a.reception.decline', '暂不接待')}
          loading={busy === row.messageId} disabled={Boolean(busy)}
          attrs={{ 'data-relay-skip': row.messageId, 'data-a2a-reception-action': 'decline' }}
          onClick={() => void decline(row)} />
      </div>
    </article>)}
    {confirming && <ReceptionConfirmDialog key={confirming.messageId} row={confirming} t={t}
      accountGeneration={accountGeneration} onClose={() => setConfirming(null)}
      onConfirmed={() => { setConfirming(null); void load(); }} />}
  </section>;
}
