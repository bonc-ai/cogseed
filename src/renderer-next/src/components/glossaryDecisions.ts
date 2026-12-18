import { z } from 'zod';

const itemSchema = z.object({
  entryRef: z.string().min(1),
  riskLevel: z.enum(['low', 'medium', 'high']).optional(),
  wrong: z.string(),
  correct: z.string(),
  action: z.enum(['replace', 'delete']),
  context: z.string(),
  count: z.number(),
});
const cardSchema = z.object({
  confirm_id: z.string().min(1),
  cid: z.string().min(1),
  turn_id: z.string().optional(),
  items: z.array(itemSchema).refine(items => new Set(items.map(item => item.entryRef)).size === items.length),
});
export type Card = z.infer<typeof cardSchema> & { batch: string; resolved?: string[] };
export const optionId = (card: Card, ref: string) => JSON.stringify([card.confirm_id, ref]);

export function glossaryDecisions(cards: Card[], selected: ReadonlySet<string>, none: boolean) {
  const pending = cards.filter(card => !card.resolved && card.items.length);
  const decisions = pending.map(card => {
    const accepted = none ? [] : card.items.map(item => item.entryRef).filter(ref => selected.has(optionId(card, ref)));
    return { confirm_id: card.confirm_id, accepted, accept_all: accepted.length > 0 && accepted.length === card.items.length };
  });
  return none || decisions.some(row => row.accepted.length) ? decisions : [];
}

const eventHeader = z.object({ cid: z.string(), confirm_id: z.string().min(1),
  status: z.string().optional(), accepted: z.array(z.string()).optional() });

export function watchGlossary(scope: Set<string>, current: () => boolean,
  closed: Set<string>, listener: Pick<NonNullable<Window['cogseed']>, 'onPushEvent'> | undefined, pending: (cid: string) => Promise<unknown[]>, render: (cards: Card[]) => void) {
  let active = true;
  const cards = new Map<string, Card>();
  const resolved = new Set<string>();
  const batches = new Map<string, { id: string; at: number }>();
  function receive(value: unknown, source?: string) {
    if (!active || !current()) return;
    const header = eventHeader.safeParse(value);
    if (!header.success) return;
    const { cid, confirm_id: token, accepted, status } = header.data;
    if (!scope.has(cid) || (source !== undefined && cid !== source)) return;
    const key = JSON.stringify([cid, token]);
    if (resolved.has(key)) return;
    if (status === 'resolved') {
      resolved.add(key);
      const existing = cards.get(key);
      if (!existing) return;
      closed.add(existing.batch);
      cards.set(key, { ...existing, resolved: accepted ?? [] });
    } else {
      if (cards.has(key)) return;
      const parsed = cardSchema.safeParse(value);
      if (!parsed.success) return;
      // Older push events without turn IDs coalesce for one second. History
      // supplies token IDs, so a restart cannot combine unrelated approvals.
      const turn = parsed.data.turn_id;
      const group = JSON.stringify([cid, turn || null]);
      const last = batches.get(group);
      const now = Date.now();
      const batch = last && !closed.has(last.id) && (turn || now - last.at < 1000) ? last.id : key;
      batches.set(group, { id: batch, at: now });
      cards.set(key, { ...parsed.data, batch });
    }
    render([...cards.values()]);
  }
  const off = listener?.onPushEvent?.('transcript_glossary.confirmation_required', event => receive(event));
  for (const cid of scope) {
    void pending(cid).then(rows => rows.forEach(row => receive(row, cid)))
      .catch(() => { /* A later source refresh or push can restore the card. */ });
  }
  return () => { active = false; off?.(); };
}
