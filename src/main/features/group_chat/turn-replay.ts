/** Pure, turn-local replay decisions. A cursor advances only after the bus
 * has stored the corresponding message. No shared cache or text-based ID. */
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { TurnOutcome } from './plan_executor';
import type { GroupMessage } from './visibility';

type Scope = { cid: string; runId?: string; actorId: string; turnId: string };
type Cursor = { scope: Scope; textEnd: number; processEnd: number; segments: readonly string[] };

export function startReplay(scope: Scope): Cursor {
  return { scope, textEnd: 0, processEnd: 0, segments: [] };
}

export function segmentIdentity({ scope, segments }: Cursor) {
  const seg = segments.length;
  const key = JSON.stringify([scope.cid, scope.runId, scope.actorId, scope.turnId, seg]);
  return { seg, messageId: 'seg-' + createHash('sha256').update(key).digest('hex').slice(0, 32) };
}

/** Existing stable submission checks still apply. A replay whose file
 * ownership or other effects changed must conflict, never quietly drop them. */
export function matchesStableMessage(current: GroupMessage, incoming: GroupMessage) {
  if (current.from !== incoming.from || current.text !== incoming.text || current.model_text !== incoming.model_text
    || !isDeepStrictEqual(current.to, incoming.to) || !isDeepStrictEqual(current.attachments, incoming.attachments)
    || !isDeepStrictEqual(current.creation_draft, incoming.creation_draft) || current.group_ack !== incoming.group_ack
    || (incoming.projection_receipt && (!isDeepStrictEqual(current.projection_receipt, incoming.projection_receipt)
      || !isDeepStrictEqual(current.references, incoming.references)))) return false;
  if (current.seg === undefined && incoming.seg === undefined) return true;
  const fields = ['seg', 'turn_id', 'run_id', 'turn_end', 'produced', 'artifacts', 'created_agents', 'created_skills',
    'cognition_save_receipts', 'marketplace_requests', 'form', 'failure_kind', 'failure_code', 'recall_citations'] as const;
  return !current.deleted_at && fields.every(field => isDeepStrictEqual(current[field], incoming[field]));
}

export function uniqueProduced(paths: readonly string[]) {
  return [...new Set(paths)];
}

// The provider may resend a complete frame, with or without deltas. Only an
// entire segment followed by an actual line break is a removable prefix.
// A sentence starting with the same words is independent text.
export function remainingTurnText(persisted: string, deltaTail: string, finalText: string): string {
  return reconcileFrames([persisted.trim()], deltaTail, finalText);
}

function reconcileFrames(prefixes: string[], deltaTail: string, finalText: string): string {
  const strip = (text: string) => {
    const start = text.trimStart();
    for (const prefix of prefixes) {
      if (!prefix || !start.startsWith(prefix)) continue;
      const rest = start.slice(prefix.length);
      if (!rest.trim()) return '';
      if (/^[ \t]*\r?\n/.test(rest)) return rest.replace(/^[ \t]*\r?\n/, '');
    }
    return text;
  };
  const final = strip(finalText);
  // A reconnect may stop partway through resending the stored prefix.
  // Compare the original frames before that overlap disappears. A stale
  // final containing only the stored text must not erase a fresh delta.
  if (final && final !== finalText && finalText.trimStart().startsWith(deltaTail.trimStart())) return final;
  const delta = strip(deltaTail);
  // A provider may include the segment separator in only one frame.
  // Ignore leading whitespace for comparison, never in the selected body.
  return final.trimStart().startsWith(delta.trimStart()) ? final : delta;
}

export function replayTail(cursor: Cursor, stream: string, final: string): string {
  const prefix = cursor.segments.join('\n');
  const raw = stream.slice(0, cursor.textEnd).trim();
  // Providers can replay the stored spans with or without separators.
  const prefixes = raw === prefix ? [prefix] : [prefix, raw].sort((a, b) => b.length - a.length);
  return reconcileFrames(prefixes, stream.slice(cursor.textEnd), final);
}

export function prepareSegment(cursor: Cursor, stream: string, processEnd: number) {
  const text = replayTail(cursor, stream, '').trim();
  if (!text) return undefined;
  return {
    text, ...segmentIdentity(cursor),
    next: { ...cursor, textEnd: stream.length, processEnd, segments: [...cursor.segments, text] },
  };
}

export function visibleTurnOutcome(outcome: TurnOutcome, split: boolean, hasHostEffects: boolean): TurnOutcome {
  if (outcome.kind === 'silent') return hasHostEffects ? { kind: 'persist', text: '' } : outcome;
  if (split && !outcome.text.trim() && !hasHostEffects && !outcome.form && !outcome.failureKind
    && !outcome.produced?.length && !outcome.createdAgents?.length && !outcome.createdSkills?.length) return { kind: 'silent' };
  return outcome;
}
