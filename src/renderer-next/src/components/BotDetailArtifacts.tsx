import { Button } from './SharedFormControls';
import { useEffect, useRef, useState } from 'react';
import { z } from 'zod';
import { invokeContract } from '../api/bridge';
import type { useI18n } from '../i18n';
import { ContactsDialog } from './ContactsDialog';
import { Icon } from './Icon';
import './bot-detail-artifacts.css';

type T = ReturnType<typeof useI18n>['t'];
type Scope = { assistantId: string; spaceId?: string | null };
type Props = Scope & { taskId?: string; t: T; accountGeneration: { current: number } };
type Action = 'preview' | 'open' | 'download';

const artifact = z.object({
  id: z.string(), cid: z.string(), name: z.string(), kind: z.enum(['file', 'web']), previewable: z.boolean(), executor: z.string().optional(),
});
type Artifact = z.output<typeof artifact>;

const preview = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('text'), text: z.string() }),
  z.object({ kind: z.literal('html'), html: z.string() }),
  z.object({ kind: z.literal('image'), url: z.string().startsWith('chat-media://output/') }),
  z.object({ kind: z.literal('frame'), url: z.string().refine(url => url.startsWith('chat-media://output/') || url.startsWith('chat-app://cid/')) }),
]);
type Preview = z.output<typeof preview>;

const contract = {
  channel: 'personal_bot.artifacts_list', result: z.object({ artifacts: z.array(artifact) }),
};
const actionContract = {
  channel: 'personal_bot.artifact_action', result: z.union([
    z.object({ preview }), z.object({ opened: z.literal(true) }), z.object({ canceled: z.boolean() }),
  ]),
};

export function BotDetailAction({ label, onClick, disabled = false, loading = false, danger = false, attrs }: {
  label: string;
  onClick: () => void;
  disabled?: boolean;
  loading?: boolean;
  danger?: boolean;
  attrs?: Record<string, string>;
}) {
  return <span><Button label={label} role={danger ? 'danger' : 'ghost'} size="sm" loading={loading}
    disabled={disabled} attrs={attrs} onClick={onClick} /></span>;
}

export function BotDetailArtifacts(props: Props) {
  return <ArtifactPanel key={JSON.stringify([props.assistantId, props.spaceId === undefined ? [] : [props.spaceId], props.accountGeneration.current, props.taskId])} {...props} />;
}

export function TaskOutputEvidence(props: Props & { taskId: string }) {
  const [open, setOpen] = useState(false);
  return <details data-task-output-evidence={props.taskId} onToggle={event => setOpen(event.currentTarget.open)}>
    <summary>{props.t('rendererNext.detail.taskOutputs')}</summary>
    {open && <BotDetailArtifacts {...props} />}
  </details>;
}

function ArtifactPanel({ assistantId, spaceId, taskId, t, accountGeneration }: Props) {
  const [state, setState] = useState<{ status: 'loading' } | { status: 'error'; error: string } | { status: 'ready'; artifacts: Artifact[] }>({ status: 'loading' });
  const [revision, setRevision] = useState(0);
  const [busy, setBusy] = useState<{ id: string; action: Action }>();
  const [receipt, setReceipt] = useState<{ id: string; type: 'done' | 'error'; message: string }>();
  const [viewer, setViewer] = useState<{ artifact: Artifact; preview: Preview }>();
  const pending = useRef(false);
  const mounted = useRef(false);
  const scope = scopeArgs(assistantId, spaceId);

  useEffect(() => {
    const account = accountGeneration.current;
    let active = true;
    mounted.current = true;
    setState({ status: 'loading' });
    void invokeContract(contract, { ...scopeArgs(assistantId, spaceId), ...(taskId ? { taskId } : {}) }).then(result => {
      if (active && account === accountGeneration.current) setState({ status: 'ready', artifacts: result.artifacts });
    }, error => {
      if (active && account === accountGeneration.current) setState({ status: 'error', error: error instanceof Error ? error.message : String(error) });
    });
    return () => { active = false; mounted.current = false; };
  }, [accountGeneration, assistantId, revision, spaceId, taskId]);

  async function act(row: Artifact, action: Action): Promise<void> {
    if (pending.current) return;
    const account = accountGeneration.current;
    const isCurrent = () => mounted.current && account === accountGeneration.current;
    pending.current = true;
    setBusy({ id: row.id, action });
    setReceipt(undefined);
    try {
      const result = await invokeContract(actionContract, { ...scope, cid: row.cid, id: row.id, action });
      if (!isCurrent()) return;
      if ('preview' in result) {
        const display = result.preview;
        if (row.kind === 'web') {
          const parts = display.kind === 'frame' && /^chat-app:\/\/cid\/([A-Za-z0-9_-]+)\/[A-Za-z0-9_-]+\/index\.html$/.exec(display.url);
          if (!parts || parts[1] !== row.cid) throw new Error('invalid web preview');
        } else if ('url' in display && display.url !== `chat-media://output/${row.cid}/${row.id}`) {
          throw new Error('invalid file preview');
        }
        setViewer({ artifact: row, preview: display });
      }
      if ('canceled' in result && result.canceled === false) {
        setReceipt({ id: row.id, type: 'done', message: t('kb.workbench.viewer_downloaded') });
      }
    } catch (error) {
      if (isCurrent()) {
        const reason = error instanceof Error ? error.message : String(error);
        const message = action === 'preview' ? t('ws.art_preview_failed')
          : action === 'open' ? t('kb.workbench.viewer_open_failed') : t('kb.workbench.viewer_download_failed');
        setReceipt({ id: row.id, type: 'error', message: `${message} ${reason}` });
      }
    } finally {
      pending.current = false;
      if (isCurrent()) setBusy(undefined);
    }
  }

  function button(row: Artifact, action: Action, label: string) {
    return <BotDetailAction label={label} disabled={Boolean(busy)} loading={busy?.id === row.id && busy.action === action}
      attrs={{ 'data-bot-artifact-action': action }} onClick={() => void act(row, action)} />;
  }

  return <div data-bot-artifacts>
    {state.status === 'loading' && <p className="state-row" role="status">{t('common.loading', '加载中…')}</p>}
    {state.status === 'error' && <div className="state-card" role="alert">
      <div><strong>{t('rendererNext.detail.artifactsLoadFailed', '读取产物失败')}</strong><p>{state.error}</p></div>
      <BotDetailAction label={t('common.retry', '重试')} onClick={() => setRevision(value => value + 1)} />
    </div>}
    {state.status === 'ready' && <>
      <BotDetailAction label={t('common.refresh', '刷新')} disabled={Boolean(busy)} onClick={() => setRevision(value => value + 1)} />
      {!state.artifacts.length
      ? <p className="section-empty">{t('rendererNext.detail.noArtifacts', '当前范围暂无产物记录')}</p>
      : <ul className="bot-detail-items">{state.artifacts.map(row => (
        <li key={row.id} data-bot-artifact-id={row.id}>
          <strong><Icon name="file-text" />{row.name}</strong>
          {row.executor && <small data-artifact-executor={row.executor}>{t('rendererNext.detail.outputExecutor', undefined, { name: row.executor })}</small>}
          <div className="bot-detail-artifact-actions">
            {row.previewable && button(row, 'preview', t('rendererNext.detail.artifactPreview', '预览'))}
            {button(row, 'open', t('common.open', '打开'))}
            {button(row, 'download', t('kb.workbench.viewer_download', '下载'))}
          </div>
          {receipt?.id === row.id && <small role={receipt.type === 'error' ? 'alert' : 'status'}>{receipt.message}</small>}
        </li>
      ))}</ul>}
    </>}
    {viewer && <ArtifactPreview artifact={viewer.artifact} preview={viewer.preview} t={t} onClose={() => setViewer(undefined)} />}
  </div>;
}

function scopeArgs(assistantId: string, spaceId: string | null | undefined): Scope {
  return { assistantId, ...(spaceId === undefined ? {} : { spaceId }) };
}

function ArtifactPreview({ artifact: row, preview: display, t, onClose }: { artifact: Artifact; preview: Preview; t: T; onClose: () => void }) {
  const [failed, setFailed] = useState(false);
  return <ContactsDialog title={row.name} onClose={onClose} initialFocus="[data-bot-artifact-close]"
    footer={<BotDetailAction label={t('common.close', '关闭')} onClick={onClose} attrs={{ 'data-bot-artifact-close': '' }} />}>
    <div className="bot-detail-artifact-preview" data-bot-artifact-preview>
      {failed && <p className="section-empty" role="alert">{t('ws.art_preview_failed')}</p>}
      {!failed && display.kind === 'text' && <pre>{display.text}</pre>}
      {!failed && display.kind === 'image' && <img src={display.url} alt={row.name} onError={() => setFailed(true)} />}
      {!failed && display.kind === 'html' && <iframe title={row.name} srcDoc={display.html} sandbox="" />}
      {!failed && display.kind === 'frame' && <iframe title={row.name} src={display.url} sandbox={row.kind === 'web' ? 'allow-scripts' : ''} onError={() => setFailed(true)} />}
    </div>
  </ContactsDialog>;
}
