import { useEffect, useLayoutEffect, useRef, useState, type MutableRefObject } from 'react';
import { z } from 'zod';
import { invokeContract } from '../api/bridge';
import type { useI18n } from '../i18n';
import { SharedButton } from './SharedFormControls';

const card = z.object({
  cid: z.string().min(1), confirm_id: z.string().min(1), path: z.string().min(1), batch: z.string().min(1),
});
const pending = { channel: 'delete_file.pending', result: z.object({ cards: z.array(card) }) };
const visible = { channel: 'delete_file.visible', result: z.object({ ok: z.literal(true) }) };
const respond = { channel: 'delete_file.respond', result: z.object({ ok: z.literal(true), resumed: z.boolean(), waitingFor: z.string().optional() }) };
type Row = z.infer<typeof card>;
type Props = {
  t: ReturnType<typeof useI18n>['t'];
  accountGeneration: MutableRefObject<number>;
  onAccepted: (cid: string) => void;
};

export function DeleteConfirmations({ cids, ...props }: Props & { cids: string }) {
  const { accountGeneration } = props;
  const [rows, setRows] = useState<Row[]>([]);
  const [receipts, setReceipts] = useState<{ rows: Row[]; granted: boolean; resumed: boolean; waitingFor?: string }[]>([]);
  const [revision, refresh] = useState(0);
  useEffect(() => {
    const scope: string[] = JSON.parse(cids);
    const account = accountGeneration.current;
    let version = 0;
    let active = true;
    const sync = async () => {
      const request = ++version;
      try {
        const result = await invokeContract(pending, { cids: scope });
        if (active && account === accountGeneration.current && request === version) {
          setRows(result.cards.filter(row => scope.includes(row.cid)));
        }
      } catch {
        // No visible acknowledgement means Main refuses the deletion.
        if (active && request === version) setRows([]);
      }
    };
    const off = window.cogseed?.onPushEvent?.('delete_file.confirmation_required', event => {
      if (scope.includes(String(event.cid))) void sync();
    });
    if (scope.length) void sync();
    return () => { active = false; off?.(); };
  }, [cids, accountGeneration, revision]);

  const scope = new Set<string>(JSON.parse(cids));
  const closed = new Set(receipts.flatMap(item => item.rows.map(row => row.confirm_id)));
  const batches = new Map<string, Row[]>();
  for (const row of rows) {
    if (!scope.has(row.cid) || closed.has(row.confirm_id)) continue;
    batches.set(row.batch, [...(batches.get(row.batch) ?? []), row]);
  }
  return <>
    {receipts.filter(item => scope.has(item.rows[0].cid)).map(item => {
      const count = item.rows.length;
      const state = item.granted ? 'confirmed' : 'cancelled';
      return <p key={item.rows[0].confirm_id} role="status" data-delete-receipt={state}>
        {props.t('local.delete_file.' + (count > 1 ? 'batch_' : '') + state, undefined, { count })}
        {item.waitingFor ? props.t('p3394.wake.pending_short', undefined, { name: item.waitingFor })
          : item.granted && !item.resumed && props.t('local.delete_file.send_to_continue')}
      </p>;
    })}
    {[...batches.values()].map(batch => <Deletion key={batch[0].confirm_id} {...props} rows={batch}
      complete={(approved, granted, resumed, waitingFor) => {
        setReceipts(previous => [...previous, { rows: approved, granted, resumed, waitingFor }]);
        refresh(n => n + 1);
      }} />)}
  </>;
}

function Deletion({ rows, t, accountGeneration, onAccepted, complete }: Props & {
  rows: Row[]; complete: (rows: Row[], granted: boolean, resumed: boolean, waitingFor?: string) => void;
}) {
  const panel = useRef<HTMLElement>(null);
  const lock = useRef(false);
  const sent = useRef(new Set<string>());
  const [ready, setReady] = useState(new Set<string>());
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const count = rows.length;
  const disabled = failed || busy || !rows.every(row => ready.has(row.confirm_id));
  useLayoutEffect(() => {
    const element = panel.current;
    if (!element?.getClientRects().length || !element.checkVisibility({ visibilityProperty: true, opacityProperty: true })) return;
    for (const { confirm_id } of rows) {
      if (sent.current.has(confirm_id)) continue;
      sent.current.add(confirm_id);
      element.scrollIntoView({ block: 'nearest' });
      void invokeContract(visible, { confirm_id }).then(() => {
        setReady(previous => new Set(previous).add(confirm_id));
      }).catch(() => setFailed(true));
    }
  }, [rows]);

  async function submit(granted: boolean) {
    if (disabled || lock.current) return;
    lock.current = true;
    setBusy(true);
    const account = accountGeneration.current;
    try {
      const result = await invokeContract(respond, { confirm_ids: rows.map(row => row.confirm_id), granted });
      if (!panel.current?.isConnected || account !== accountGeneration.current) return;
      complete(rows, granted, result.resumed, result.waitingFor);
      if (result.resumed) onAccepted(rows[0].cid);
    } catch {
      setFailed(true);
    } finally {
      setBusy(false);
    }
  }
  const label = (key: string) => t('local.delete_file.' + (count > 1 ? 'batch_' : '') + key, undefined, { count });
  return <section ref={panel} className="thread-message" data-delete-request={rows[0].cid} aria-label={label('title')} aria-busy={busy}>
    <h3>{label('title')}</h3>
    <p>{label('message')}</p>
    <ul>{rows.map(row => <li key={row.confirm_id}><code dir="auto">{row.path}</code></li>)}</ul>
    {failed && <p role="alert">{t('local.delete_file.failed')}</p>}
    <div className="task-card-actions">
      <SharedButton role="secondary" label={t('local.delete_file.cancel_button')} disabled={disabled}
        attrs={{ 'data-delete-act': 'cancel' }} onClick={() => void submit(false)} />
      <SharedButton role="danger" label={label('confirm_button')} disabled={disabled}
        attrs={{ 'data-delete-act': 'ok' }} onClick={() => void submit(true)} />
    </div>
  </section>;
}
