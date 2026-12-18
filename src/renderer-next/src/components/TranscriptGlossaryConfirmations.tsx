import { useEffect, useLayoutEffect, useRef, useState, type MutableRefObject } from 'react';
import { z } from 'zod';
import { glossaryDecisions, optionId, watchGlossary, type Card } from './glossaryDecisions';
import { invokeContract } from '../api/bridge';
import type { useI18n } from '../i18n';
import { Checkbox, SharedButton } from './SharedFormControls';

type T = ReturnType<typeof useI18n>['t'];
export function TranscriptGlossaryConfirmations({ cids, t, accountGeneration, onAccepted }: {
  cids: string;
  t: T;
  accountGeneration: MutableRefObject<number>;
  onAccepted: (cid: string) => void;
}) {
  const closed = useRef(new Set<string>());
  const [cards, setCards] = useState<Card[]>([]);
  useEffect(() => {
    const account = accountGeneration.current;
    const scope = new Set<string>(JSON.parse(cids));
    const contract = { channel: 'transcript_glossary.pending', result: z.object({ confirmations: z.array(z.unknown()) }) };
    setCards([]);
    return watchGlossary(scope, () => account === accountGeneration.current, closed.current, window.cogseed,
      async cid => (await invokeContract(contract, { cid })).confirmations, setCards);
  }, [cids, accountGeneration]);

  const scope = new Set<string>(JSON.parse(cids));
  const groups = new Map<string, Card[]>();
  for (const card of cards) {
    if (scope.has(card.cid)) groups.set(card.batch, [...(groups.get(card.batch) ?? []), card]);
  }
  return [...groups].map(([key, batch]) =>
    <GlossaryCard key={key} cards={batch} t={t} accountGeneration={accountGeneration} closed={closed} onAccepted={onAccepted} />);
}

function GlossaryCard({ cards, t, accountGeneration, onAccepted, closed }: {
  cards: Card[];
  closed: MutableRefObject<Set<string>>;
  t: T;
  accountGeneration: MutableRefObject<number>;
  onAccepted: (cid: string) => void;
}) {
  const panel = useRef<HTMLElement>(null);
  const submitting = useRef(false);
  const [selection, setSelection] = useState(new Set<string>());
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const [result, setResult] = useState<{ count: number; resumed: boolean }>();
  const acknowledged = useRef(new Set<string>());
  const submitted = useRef(new Map<string, { accepted: string[]; resumed: boolean }>());
  const [completed, setCompleted] = useState<string[]>([]);
  const [first] = cards;
  const rows = cards.flatMap(card => card.items.map(item => ({ item, card, key: optionId(card, item.entryRef) })));
  const pending = cards.filter(card => !card.resolved && !completed.includes(card.confirm_id));
  const decisions = glossaryDecisions(pending, selection, false);
  const latest = useRef(cards);
  useLayoutEffect(() => {
    latest.current = cards;
    const element = panel.current;
    if (!element?.getClientRects().length || !element.checkVisibility({ visibilityProperty: true, opacityProperty: true })) return;
    for (const card of cards) {
      if (!card.items.length || card.resolved || acknowledged.current.has(card.confirm_id)) continue;
      acknowledged.current.add(card.confirm_id);
      void invokeContract({ channel: 'transcript_glossary.visible', result: z.object({ ok: z.boolean() }) },
        { confirm_id: card.confirm_id }).catch(() => { /* Main falls back to a text prompt. */ });
    }
  }, [cards]);

  async function submit(none: boolean) {
    if (submitting.current || result) return;
    const work = none ? glossaryDecisions(pending, selection, true) : decisions;
    if (!work.length) return;
    closed.current.add(first.batch);
    submitting.current = true;
    setBusy(true);
    setFailed(false);
    const account = accountGeneration.current;
    const current = () => Boolean(panel.current?.isConnected) && account === accountGeneration.current;
    try {
      for (const decision of work) {
        if (!current()) return;
        if (submitted.current.has(decision.confirm_id) || latest.current.some(card =>
          card.confirm_id === decision.confirm_id && card.resolved)) continue;
        const response = await invokeContract({
          channel: 'transcript_glossary.confirm', result: z.object({ ok: z.literal(true), resumed: z.boolean() }),
        }, decision);
        if (!current()) return;
        submitted.current.set(decision.confirm_id, { accepted: decision.accepted, resumed: response.resumed });
        setCompleted([...submitted.current.keys()]);
      }
      if (current()) {
        const receipts = [...submitted.current.values()];
        setResult({ count: receipts.reduce((sum, row) => sum + row.accepted.length, 0), resumed: receipts.every(row => row.resumed) });
        onAccepted(first.cid);
      }
    } catch {
      if (current()) setFailed(true);
    } finally {
      submitting.current = false;
      if (current()) setBusy(false);
    }
  }

  const id = `glossary-${first.cid}-${first.confirm_id}`;
  const locked = busy || !pending.some(card => card.items.length);
  return <section ref={panel} className="thread-message" data-transcript-glossary-card={first.cid} aria-labelledby={id}>
    <h3 id={id}>{t('transcript.glossary.confirm.title', undefined, { count: rows.length })}</h3>
    {result ? <p role="status">
      {result.resumed
        ? t(result.count ? 'transcript.glossary.confirm.applied' : 'transcript.glossary.confirm.none_applied', undefined, { count: result.count })
        : t('transcript.glossary.confirm.send_hint')}
    </p> : <>
      {cards.some(card => card.resolved) ? <p role="status">{t('transcript.glossary.confirm.recorded', undefined, { count: cards.flatMap(card => card.resolved ?? []).length })}</p>
        : <p>{t('transcript.glossary.confirm.hint')}</p>}
      <ul>
        {rows.map(({ card, item, key }, index) => {
          const accepted = card.resolved ?? submitted.current.get(card.confirm_id)?.accepted;
          const label = item.action === 'delete'
            ? t('transcript.glossary.confirm.delete', undefined, { wrong: item.wrong })
            : `${item.wrong} → ${item.correct}`;
          return <li key={key}>
            <label><Checkbox id={`${id}-${index}`} label={label} disabled={locked || !!accepted}
              value={accepted ? accepted.includes(item.entryRef) : selection.has(key)}
              onChange={checked => setSelection(previous => {
                const next = new Set(previous);
                if (checked) next.add(key);
                else next.delete(key);
                return next;
              })}
              attrs={{ 'data-glossary-ref': item.entryRef }} /> {label}</label>
            <p>{t(`transcript.glossary.risk.${item.riskLevel ?? 'high'}`)} · {item.context} · {t('transcript.glossary.confirm.count', undefined, { count: item.count })}</p>
          </li>;
        })}
      </ul>
      {failed && <p role="alert">{t('transcript.glossary.confirm.failed')}</p>}
      <div className="task-card-actions">
        <SharedButton role="secondary" label={t('transcript.glossary.confirm.none')} disabled={locked}
          attrs={{ 'data-transcript-glossary-none': '' }} onClick={() => void submit(true)} />
        <SharedButton role="primary" label={t('transcript.glossary.confirm.apply')} disabled={locked || !decisions.length}
          attrs={{ 'data-transcript-glossary-apply': '' }} onClick={() => void submit(false)} />
      </div>
    </>}
  </section>;
}
