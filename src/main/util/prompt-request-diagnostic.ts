/** Actual wire-prefix diagnostics, independent of prompt_prefix_digest v2.
 * Summaries retain only hashes/counts in owning-process memory. JSON.stringify
 * preserves wire field/array order; do not use canonical/sorted JSON here.
 * matchedChars counts UTF-16 code units of text in fully matched wire messages,
 * excluding system/schema/JSON syntax. It is never a tokenizer estimate.
 */
import { createHash } from 'node:crypto';

export type PromptRequestResetReason =
  | 'initial' | 'append' | 'model_changed' | 'route_changed' | 'system_changed' | 'tool_schema_changed'
  | 'scope_changed' | 'source_changed' | 'renderer_changed'
  | 'legacy_projection' | 'checkpoint_compacted' | 'history_mismatch';
export interface PromptRequestDiagnostic {
  version: 1;
  checkpointEpoch: number;
  matchedMessages: number;
  matchedChars: number;
  firstMismatchIndex?: number;
  reasons: PromptRequestResetReason[];
}
export interface PromptRequestResetReceipt {
  checkpointEpoch: number;
  reason?: PromptRequestResetReason;
  /** Hash of an accepted control, including its stable source-prefix proof. */
  controlDigest?: string;
}
export interface PromptRequestProjection {
  checkpointEpoch: number;
  scopeDigest: string;
  rendererVersion: number;
  /** Source proof coordinates from the verified projection, never compared as
   * a source identity (ordinary append changes this digest). Not retained. */
  sourceDigest?: string;
  throughRawRecord?: number;
  /** Last accepted control identity; normal raw append does not change it. */
  controlHeadDigest?: string;
  /** Current verified reset only, gated by checkpointEpoch for legacy callers.
   * A full raw-source digest changes on ordinary append and is NOT an identity. */
  resetReasons?: readonly PromptRequestResetReason[];
  /** Accepted control ancestry since the latest invalid-prefix recovery. Actual
   * submission locates its previous head here; numeric epochs can be reused. */
  resetHistory?: readonly PromptRequestResetReceipt[];
}
export interface PromptRequestSummary {
  model: string;
  route: string;
  system: string;
  tools: string;
  messages: readonly { digest: string; chars: number }[];
  projection?: PromptRequestProjection;
}
const REASONS: readonly PromptRequestResetReason[] = ['initial', 'append', 'model_changed', 'route_changed', 'system_changed', 'tool_schema_changed', 'scope_changed', 'source_changed', 'renderer_changed', 'legacy_projection', 'checkpoint_compacted', 'history_mismatch'];
const validControlDigest = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const PROJECTION_REASONS: readonly PromptRequestResetReason[] = ['scope_changed', 'source_changed', 'renderer_changed', 'legacy_projection', 'checkpoint_compacted'];
export function promptRequestHash(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value) ?? 'undefined').digest('hex');
}
export function summarizePromptRequest(input: {
  model: unknown; route: unknown; system: unknown; tools: unknown;
  messages: readonly unknown[]; textChars: readonly number[]; projection?: PromptRequestProjection;
}): PromptRequestSummary {
  return {
    model: promptRequestHash(input.model), route: promptRequestHash(input.route),
    system: promptRequestHash(input.system), tools: promptRequestHash(input.tools),
    messages: input.messages.map((message, i) => ({ digest: promptRequestHash(message), chars: input.textChars[i] ?? 0 })),
    ...(input.projection ? { projection: {
      checkpointEpoch: input.projection.checkpointEpoch,
      scopeDigest: promptRequestHash(input.projection.scopeDigest), rendererVersion: input.projection.rendererVersion,
      ...(validControlDigest(input.projection.controlHeadDigest) ? { controlHeadDigest: input.projection.controlHeadDigest } : {}),
      resetReasons: PROJECTION_REASONS.filter(reason => input.projection?.resetReasons?.includes(reason)),
      ...(input.projection.resetHistory !== undefined ? { resetHistory: input.projection.resetHistory
        .filter(reset => Number.isSafeInteger(reset.checkpointEpoch) && reset.checkpointEpoch > 0
          && (validControlDigest(reset.controlDigest) || (reset.reason !== undefined && PROJECTION_REASONS.includes(reset.reason))))
        .map(reset => ({ checkpointEpoch: reset.checkpointEpoch,
          ...(reset.reason !== undefined && PROJECTION_REASONS.includes(reset.reason) ? { reason: reset.reason } : {}),
          ...(validControlDigest(reset.controlDigest) ? { controlDigest: reset.controlDigest } : {}) })) } : {}),
    } } : {}),
  };
}
export function diagnosePromptRequest(previous: PromptRequestSummary | undefined, current: PromptRequestSummary): PromptRequestDiagnostic {
  const diagnostic: PromptRequestDiagnostic = { version: 1, checkpointEpoch: current.projection?.checkpointEpoch ?? 0,
    matchedMessages: 0, matchedChars: 0, reasons: [] };
  if (!previous) { diagnostic.reasons.push('initial'); return diagnostic; }
  const add = (reason: PromptRequestResetReason) => { if (!diagnostic.reasons.includes(reason)) diagnostic.reasons.push(reason); };
  for (const [field, reason] of [['model', 'model_changed'], ['route', 'route_changed'], ['system', 'system_changed'], ['tools', 'tool_schema_changed']] as const) {
    if (previous[field] !== current[field]) add(reason);
  }
  if (previous.projection?.scopeDigest !== current.projection?.scopeDigest) add('scope_changed');
  if (previous.projection?.rendererVersion !== current.projection?.rendererVersion) add('renderer_changed');
  if (current.projection?.controlHeadDigest && current.projection.resetHistory !== undefined) {
    if (previous.projection?.controlHeadDigest !== current.projection.controlHeadDigest) {
      // A missing old head means its source ancestry no longer validates. The
      // loop supplies only the accepted recovery segment, so consume that valid
      // segment even if recovery reused the previously submitted epoch number.
      const previousIndex = current.projection.resetHistory.findIndex(reset => reset.controlDigest === previous.projection?.controlHeadDigest);
      for (const reset of current.projection.resetHistory.slice(previousIndex + 1)) {
        if (reset.reason !== undefined && PROJECTION_REASONS.includes(reset.reason)) add(reset.reason);
      }
    }
  } else if (previous.projection?.checkpointEpoch !== current.projection?.checkpointEpoch) {
    if (current.projection?.resetHistory !== undefined) {
      for (const reset of current.projection.resetHistory) {
        if (reset.checkpointEpoch > (previous.projection?.checkpointEpoch ?? 0)
          && reset.checkpointEpoch <= current.projection.checkpointEpoch
          && reset.reason !== undefined && PROJECTION_REASONS.includes(reset.reason)) add(reset.reason);
      }
    } else {
      for (const reason of current.projection?.resetReasons ?? []) if (PROJECTION_REASONS.includes(reason)) add(reason);
    }
  }
  const limit = Math.min(previous.messages.length, current.messages.length);
  while (diagnostic.matchedMessages < limit) {
    const i = diagnostic.matchedMessages;
    if (previous.messages[i].digest !== current.messages[i].digest) break;
    diagnostic.matchedMessages++;
    diagnostic.matchedChars += current.messages[i].chars;
  }
  if (diagnostic.matchedMessages < previous.messages.length) {
    diagnostic.firstMismatchIndex = diagnostic.matchedMessages;
    add('history_mismatch');
  }
  // Identical network retries also have an unchanged append-compatible prefix.
  if (!diagnostic.reasons.length) add('append');
  return diagnostic;
}
/** Strict allowlist at the untrusted event / persistence boundary. */
export function sanitizePromptRequestDiagnostic(value: unknown): PromptRequestDiagnostic | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const d = value as PromptRequestDiagnostic;
  const count = (n: unknown) => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0;
  if (d.version !== 1 || !count(d.checkpointEpoch) || !count(d.matchedMessages) || !count(d.matchedChars)
    || !Array.isArray(d.reasons) || (d.firstMismatchIndex !== undefined && !count(d.firstMismatchIndex))) return undefined;
  return { version: 1, checkpointEpoch: d.checkpointEpoch, matchedMessages: d.matchedMessages, matchedChars: d.matchedChars,
    ...(d.firstMismatchIndex !== undefined ? { firstMismatchIndex: d.firstMismatchIndex } : {}),
    reasons: REASONS.filter(reason => d.reasons.includes(reason)) };
}
/** Owned by provider, shared across protocols. No raw prompts, global registry,
 * or restart reconstruction. LRU eviction / >4096-message requests intentionally
 * lose ancestry: the next submission is initial. Worker disposal disables writes
 * too, so late in-flight completions cannot repopulate released state.
 */
export class PromptRequestDiagnosticStore {
  private readonly baselines = new Map<string, PromptRequestSummary>();
  private disposed = false;
  constructor(private readonly maxSessions = 128) {}
  submitted(userId: string, runtimeSessionId: string, current: PromptRequestSummary): PromptRequestDiagnostic {
    const key = JSON.stringify([userId, runtimeSessionId]);
    const result = diagnosePromptRequest(this.baselines.get(key), current);
    this.baselines.delete(key);
    if (!this.disposed && current.messages.length <= 4096 && this.maxSessions > 0) {
      // Only the last submitted coordinate is needed for the next comparison.
      // Do not retain an ever-growing journal of historical reset receipts.
      this.baselines.set(key, { ...current, ...(current.projection ? { projection: {
        checkpointEpoch: current.projection.checkpointEpoch, scopeDigest: current.projection.scopeDigest,
        rendererVersion: current.projection.rendererVersion,
        ...(current.projection.controlHeadDigest ? { controlHeadDigest: current.projection.controlHeadDigest } : {}),
      } } : {}) });
      while (this.baselines.size > this.maxSessions) this.baselines.delete(this.baselines.keys().next().value!);
    }
    return result;
  }
  disposeSession(userId: string, runtimeSessionId: string): void { this.baselines.delete(JSON.stringify([userId, runtimeSessionId])); }
  dispose(): void { this.baselines.clear(); this.disposed = true; }
}
