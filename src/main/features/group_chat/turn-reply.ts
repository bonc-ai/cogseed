import type { ProcessCollector } from '../chat_events/process-persist';
import { mayStartProviderCalls, startsWithProviderCalls } from './router';
import { replayTail, type startReplay } from './turn-replay';

type Cursor = ReturnType<typeof startReplay>;

/** One actor turn only. Text is accumulated independently of whether an actor
 * is visible. The bus owns emission, cancellation and the durable cursor. */
export class TurnReply {
  private stream = '';
  private segment = '';
  private heldPrefix = '';
  private finalText = '';
  private readonly phaseSegments: string[] = [];
  private readonly phaseItemIds = new Set<string>();
  private bookkeeping = false;
  private promoted = false;
  readonly promotedItemIds = new Set<string>();

  constructor(private readonly collector: ProcessCollector) {}

  get streamedText() { return this.stream; }

  setCliResult(text: string) {
    this.stream = this.finalText = text;
  }

  /** Buffer an ambiguous opening tag until it matches or diverges. */
  delta<T extends { text?: string }>(event: T): T | undefined {
    const piece = typeof event.text === 'string' ? event.text : '';
    this.stream += piece;
    this.segment += piece;
    if (startsWithProviderCalls(this.segment)) return undefined;
    if (mayStartProviderCalls(this.segment)) {
      this.heldPrefix = this.segment;
      return undefined;
    }
    if (!this.heldPrefix) return event;
    const text = this.heldPrefix + piece;
    this.heldPrefix = '';
    return { ...event, text };
  }

  /** Progress may split a reply, but a usage event never ends the answer. */
  flushIntermediate() {
    if (!this.segment) return;
    const before = this.collector.entries.length;
    this.collector.feed({ type: 'text-segment', text: this.segment });
    this.phaseSegments.push(this.segment);
    for (const entry of this.collector.entries.slice(before)) {
      if (entry.type === 'chatItem' && entry.item.type === 'chat.item' && entry.item.kind === 'text') {
        this.phaseItemIds.add(entry.item.itemId);
      }
    }
    this.segment = this.heldPrefix = '';
  }

  onTool(name: unknown) {
    // Adoption reporting must never become a new business answer.
    if (name === 'report_ability_asset_usage') {
      this.bookkeeping = true;
      return;
    }
    this.flushIntermediate();
    this.resetPhase();
  }

  /** Only after enqueue succeeds. The stored bubble no longer belongs to the final answer. */
  afterDispatch() {
    this.segment = this.heldPrefix = '';
    this.resetPhase();
  }

  private resetPhase() {
    this.phaseSegments.length = 0;
    this.phaseItemIds.clear();
    this.bookkeeping = false;
  }

  finish(cursor: Cursor, text: string) {
    if (this.bookkeeping) {
      this.finalText = this.phaseSegments.join('') + this.segment;
      this.promoted = true;
      for (const id of this.phaseItemIds) this.promotedItemIds.add(id);
    } else if (cursor.segments.length) {
      this.finalText = text;
    } else {
      // A provider may complete a partial stream in its terminal frame.
      this.finalText = this.segment === this.stream ? replayTail(cursor, this.stream, text)
        : this.segment.trim() ? this.segment : text;
    }
  }

  result(cursor: Cursor, aborted: boolean): string {
    // A stopped provider can emit only an error. Preserve the text already shown.
    const text = this.finalText || ((!this.promoted || aborted) ? this.stream : '');
    return cursor.segments.length && !this.promoted ? replayTail(cursor, this.stream, text) : text;
  }
}
