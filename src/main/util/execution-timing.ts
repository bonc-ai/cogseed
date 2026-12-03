/**
 * Per-process execution timing (P0/P1).
 *
 * Only ids, phase names, durations and counters leave this module. User text,
 * prompts, tool payloads and file contents never do.
 *
 * Measurement rules (design §8):
 * - Durations come from ONE monotonic clock in this process. Two processes are
 *   correlated by ids/events, never by subtracting `performance.now()`.
 * - Wall-clock total is the elapsed time between marks. Summed tool spans are
 *   labelled as a span sum, so parallel work can never be added up to fake the
 *   total.
 * - A provider that reports no usage/cache fields leaves them absent (unknown);
 *   absent is not `0`.
 */

export type ExecutionPhase =
  | 'received'
  | 'context_assembled'
  | 'memory_loaded'
  | 'prompt_assembled'
  | 'first_dispatch'
  | 'first_visible_text'
  | 'first_progress_output'
  | 'first_answer_output'
  /** Compatibility alias for first_answer_output; not a factual verifier. */
  | 'first_useful_output'
  | 'first_action'
  | 'completed'
  | 'background_enqueued'
  | 'background_started'
  | 'background_completed';

export const EXECUTION_PHASES: readonly ExecutionPhase[] = Object.freeze([
  'received',
  'context_assembled',
  'memory_loaded',
  'prompt_assembled',
  'first_dispatch',
  'first_visible_text',
  'first_progress_output',
  'first_answer_output',
  'first_useful_output',
  'first_action',
  'completed',
  'background_enqueued',
  'background_started',
  'background_completed',
]);

export interface TokenUsage {
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
}

export interface ExecutionTimingSnapshot {
  schemaVersion: 1;
  requestId: string;
  traceId?: string;
  /** Milliseconds from `received` to each phase's first occurrence. */
  phaseElapsedMs: Partial<Record<ExecutionPhase, number>>;
  markCounts: Partial<Record<ExecutionPhase, number>>;
  durations: {
    /** Wall clock from `received` to `completed` (or to snapshot time). */
    totalMs: number;
    modelWaitMs: number;
    /** Explicitly a sum of spans, not wall clock: parallel calls overlap. */
    sumToolSpanMs: number;
    /** Time between tool completions and the next dispatch. */
    toolGapMs: number;
  };
  counters: {
    foregroundModelRequests: number;
    backgroundModelRequests: number;
    modelRetries: number;
    toolCalls: number;
    toolErrors: number;
    toolRejections: number;
    reuseAdoptions: number;
    /** False when no production path records reuse adoption: a zero count then
     *  means "not collected", not "no reuse happened". */
    reuseCollected: boolean;
    backgroundEnqueued: number;
    backgroundCompleted: number;
  };
  usage: {
    foreground: TokenUsage & { reported: boolean };
    background: TokenUsage & { reported: boolean };
  };
  /** Parallelism observed, so overlapping span sums stay interpretable. */
  maxConcurrentTools: number;
}

export interface ExecutionTimingClock {
  /** Monotonic milliseconds. Defaults to `process.hrtime.bigint()`. */
  now: () => number;
}

const HRTIME_ORIGIN = process.hrtime.bigint();

export function monotonicNowMs(): number {
  return Number(process.hrtime.bigint() - HRTIME_ORIGIN) / 1_000_000;
}

export interface ExecutionTiming {
  readonly requestId: string;
  mark(phase: ExecutionPhase): number;
  /** Capture on this recorder's clock, commit only if the completed round
   * qualifies. This preserves first-token time without classifying tool-round
   * prose as a final answer before the tool calls have arrived. */
  captureMark(phase: ExecutionPhase): () => void;
  recordModelRound(input: {
    durationMs: number;
    background?: boolean;
    retry?: boolean;
    usage?: TokenUsage;
  }): void;
  recordToolCall(input: {
    durationMs: number;
    isError?: boolean;
    rejected?: boolean;
    concurrent?: number;
  }): void;
  recordToolGap(durationMs: number): void;
  recordReuseAdoption(): void;
  recordBackgroundEnqueued(): void;
  recordBackgroundCompleted(durationMs: number): void;
  elapsedSince(phase: ExecutionPhase): number | undefined;
  snapshot(): ExecutionTimingSnapshot;
}

function assertDuration(value: number, label: string): number {
  if (!Number.isFinite(value) || value < 0) throw new Error(`invalid execution timing ${label}`);
  return value;
}

function addUsage(target: TokenUsage, usage: TokenUsage | undefined): boolean {
  if (!usage) return false;
  let reported = false;
  for (const key of ['inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens'] as const) {
    const value = usage[key];
    if (value === undefined) continue;
    if (!Number.isFinite(value) || value < 0) continue;
    target[key] = (target[key] ?? 0) + value;
    reported = true;
  }
  return reported;
}

/**
 * Create one recorder for one foreground request. A recorder is not shared
 * across requests: a conversation-level aggregate would mix concurrent runs and
 * produce a total that no user ever waited.
 */
export function createExecutionTiming(input: {
  requestId: string;
  traceId?: string;
  clock?: ExecutionTimingClock;
}): ExecutionTiming {
  if (!input.requestId) throw new Error('execution timing requires a request id');
  const clock = input.clock ?? { now: monotonicNowMs };
  const startedAt = clock.now();
  const phaseElapsedMs: Partial<Record<ExecutionPhase, number>> = {};
  const markCounts: Partial<Record<ExecutionPhase, number>> = {};
  const durations = { modelWaitMs: 0, sumToolSpanMs: 0, toolGapMs: 0 };
  const counters = {
    foregroundModelRequests: 0,
    backgroundModelRequests: 0,
    modelRetries: 0,
    toolCalls: 0,
    toolErrors: 0,
    toolRejections: 0,
    reuseAdoptions: 0,
    backgroundEnqueued: 0,
    backgroundCompleted: 0,
  };
  let reuseCollected = false;
  const usage = {
    foreground: {} as TokenUsage & { reported: boolean },
    background: {} as TokenUsage & { reported: boolean },
  };
  usage.foreground.reported = false;
  usage.background.reported = false;
  let maxConcurrentTools = 0;
  let backgroundMs = 0;
  let completedAt: number | undefined;

  function markAt(phase: ExecutionPhase, at: number): number {
    if (!EXECUTION_PHASES.includes(phase)) throw new Error(`unknown execution timing phase: ${String(phase)}`);
    markCounts[phase] = (markCounts[phase] ?? 0) + 1;
    if (phaseElapsedMs[phase] === undefined) phaseElapsedMs[phase] = at - startedAt;
    if (phase === 'completed' && completedAt === undefined) completedAt = at;
    return at - startedAt;
  }

  return {
    requestId: input.requestId,
    mark(phase: ExecutionPhase): number {
      return markAt(phase, clock.now());
    },
    captureMark(phase): () => void {
      if (!EXECUTION_PHASES.includes(phase)) throw new Error(`unknown execution timing phase: ${String(phase)}`);
      const at = clock.now();
      let committed = false;
      return () => {
        if (committed) return;
        committed = true;
        markAt(phase, at);
      };
    },
    recordModelRound(round): void {
      const durationMs = assertDuration(round.durationMs, 'model duration');
      durations.modelWaitMs += durationMs;
      if (round.background) {
        counters.backgroundModelRequests += 1;
        usage.background.reported = addUsage(usage.background, round.usage) || usage.background.reported;
      } else {
        counters.foregroundModelRequests += 1;
        usage.foreground.reported = addUsage(usage.foreground, round.usage) || usage.foreground.reported;
      }
      if (round.retry) counters.modelRetries += 1;
    },
    recordToolCall(call): void {
      const durationMs = assertDuration(call.durationMs, 'tool duration');
      counters.toolCalls += 1;
      durations.sumToolSpanMs += durationMs;
      if (call.isError) counters.toolErrors += 1;
      if (call.rejected) counters.toolRejections += 1;
      if (call.concurrent !== undefined && Number.isInteger(call.concurrent)) {
        maxConcurrentTools = Math.max(maxConcurrentTools, call.concurrent);
      }
    },
    recordToolGap(durationMs: number): void {
      durations.toolGapMs += assertDuration(durationMs, 'tool gap');
    },
    recordReuseAdoption(): void {
      reuseCollected = true;
      counters.reuseAdoptions += 1;
    },
    recordBackgroundEnqueued(): void {
      counters.backgroundEnqueued += 1;
      if (phaseElapsedMs.background_enqueued === undefined) {
        phaseElapsedMs.background_enqueued = clock.now() - startedAt;
      }
    },
    recordBackgroundCompleted(durationMs: number): void {
      counters.backgroundCompleted += 1;
      backgroundMs += assertDuration(durationMs, 'background duration');
    },
    elapsedSince(phase: ExecutionPhase): number | undefined {
      const elapsed = phaseElapsedMs[phase];
      return elapsed === undefined ? undefined : elapsed;
    },
    snapshot(): ExecutionTimingSnapshot {
      const end = completedAt ?? clock.now();
      return {
        schemaVersion: 1,
        requestId: input.requestId,
        ...(input.traceId ? { traceId: input.traceId } : {}),
        phaseElapsedMs: { ...phaseElapsedMs },
        markCounts: { ...markCounts },
        durations: {
          totalMs: end - startedAt,
          modelWaitMs: durations.modelWaitMs,
          sumToolSpanMs: durations.sumToolSpanMs,
          toolGapMs: durations.toolGapMs,
        },
        counters: { ...counters, reuseCollected },
        usage: {
          foreground: { ...usage.foreground },
          background: { ...usage.background },
        },
        maxConcurrentTools,
      };
    },
  };
}

/**
 * Status/heartbeat phrases. A model may stream one of these token by token
 * ("正在" → "处" → "理" → "…"), so the useful-output decision needs the
 * prefix-aware check below, not only an exact match.
 */
const STATUS_PLACEHOLDER_PHRASES: readonly string[] = Object.freeze([
  '正在', '正在处理', '处理中', '稍等', '请稍候', '马上', '好的稍等', '收到稍等',
  'thinking', 'working on it', 'one moment', 'just a moment',
]);

const STATUS_DECORATION = /[*_`\s。.…!！~～、，,]/gu;

/** Strip decorations a model puts around/inside a status phrase, case-folded. */
function statusCore(text: string): string {
  return text.replace(STATUS_DECORATION, '').toLowerCase();
}

/**
 * Could the accumulated stream still become a status placeholder? True while
 * the visible text is empty, is an exact placeholder, or is a prefix of one.
 * Once the text diverges (real content or a longer phrase), it is useful.
 */
export function isPossibleStatusPlaceholderPrefix(text: string): boolean {
  const core = statusCore(text || '');
  if (!core) return true;
  return STATUS_PLACEHOLDER_PHRASES.some((phrase) => statusCore(phrase).startsWith(core));
}

/** First useful output is a real reply, never a status placeholder/heartbeat. */
export function isStatusPlaceholderText(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return true;
  const core = statusCore(trimmed);
  if (core && STATUS_PLACEHOLDER_PHRASES.some((phrase) => statusCore(phrase) === core)) return true;
  // Typing dots and bare punctuation carry no answer. Everything else is
  // counted as a real reply: a heuristic that discards short real answers is
  // worse than counting one short answer as useful.
  return /^[.\u2026\u3002!！?？~～\s]+$/.test(trimmed);
}
