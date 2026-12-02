/**
 * First-round prediction envelope (P2: design §9).
 *
 * The model's own round may carry one machine metadata block. It is an
 * expectation, not task acceptance and not permission:
 * - only the joint-v1 route enables parsing; the legacy stream is untouched;
 * - exactly ONE complete top-level block is accepted; look-alikes inside code
 *   fences, repeated blocks, malformed JSON and over-limit blocks are invalid;
 * - the block never leaks into the visible reply (cross-chunk and EOF
 *   half-tags included);
 * - task/run/instance/forecast ids are host-bound, so a model that names them
 *   invalidates its own block;
 * - absence/invalidity is recorded, never "repaired" by another model call.
 *
 * Pure: the filter is a state machine over text chunks. No IO, no model calls.
 */

import {
  validateAssertion,
  type Assertion,
} from './execution-contract';

export const MAX_FORECAST_BLOCK_BYTES = 8 * 1024;
export const MAX_EXPECTED_ACTIONS = 32;
export const MAX_FORECAST_ASSERTIONS = 16;

const OPEN_TAG = '<execution-forecast>';
const CLOSE_TAG = '</execution-forecast>';

export interface ExpectedAction {
  ordinal: number;
  toolName: string;
}

export interface ForecastEnvelope {
  schemaVersion: 1;
  expectedActions: ExpectedAction[];
  assertions: Assertion[];
  horizon: { kind: 'action' | 'milestone' | 'task'; ref: string };
}

export type ForecastParseStatus = 'accepted' | 'absent' | 'invalid' | 'unsupported';

export type ForecastInvalidCode =
  | 'malformed_json'
  | 'not_an_object'
  | 'unsupported_schema_version'
  | 'identity_self_report'
  | 'expected_actions_invalid'
  | 'too_many_expected_actions'
  | 'assertions_invalid'
  | 'too_many_assertions'
  | 'horizon_invalid'
  | 'unknown_field'
  | 'block_too_large'
  | 'duplicate_block'
  | 'late_forecast'
  | 'unterminated_block';

export interface ForecastParseResult {
  status: ForecastParseStatus;
  forecast?: ForecastEnvelope;
  code?: ForecastInvalidCode;
}

const TOP_LEVEL_FIELDS: ReadonlySet<string> = new Set([
  'schemaVersion', 'expectedActions', 'assertions', 'horizon',
]);

/** Host-bound identities. A model claiming any of these voids the block. */
const FORBIDDEN_FIELDS: ReadonlySet<string> = new Set([
  'taskId', 'runId', 'instanceId', 'traceId', 'forecastId', 'taskRevision', 'policyVersion',
]);

const TOOL_NAME_PATTERN = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,79}$/;

/**
 * Validate one already-extracted JSON document. Kept separate from the stream
 * filter so a caller that has the whole block (tests, replay tooling) can
 * validate it without simulating chunks.
 */
export function validateForecastEnvelope(raw: unknown): ForecastParseResult {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { status: 'invalid', code: 'not_an_object' };
  }
  const record = raw as Record<string, unknown>;
  if (record.schemaVersion !== 1) return { status: 'invalid', code: 'unsupported_schema_version' };
  for (const key of Object.keys(record)) {
    if (FORBIDDEN_FIELDS.has(key)) return { status: 'invalid', code: 'identity_self_report' };
    if (!TOP_LEVEL_FIELDS.has(key)) return { status: 'invalid', code: 'unknown_field' };
  }
  const actions = record.expectedActions;
  if (actions !== undefined) {
    if (!Array.isArray(actions)) return { status: 'invalid', code: 'expected_actions_invalid' };
    if (actions.length > MAX_EXPECTED_ACTIONS) return { status: 'invalid', code: 'too_many_expected_actions' };
    let previousOrdinal = -1;
    for (const item of actions) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) {
        return { status: 'invalid', code: 'expected_actions_invalid' };
      }
      const action = item as Record<string, unknown>;
      const extra = Object.keys(action).filter(key => key !== 'ordinal' && key !== 'toolName');
      if (extra.length) return { status: 'invalid', code: 'expected_actions_invalid' };
      if (typeof action.ordinal !== 'number' || !Number.isInteger(action.ordinal) || action.ordinal <= previousOrdinal) {
        return { status: 'invalid', code: 'expected_actions_invalid' };
      }
      if (typeof action.toolName !== 'string' || !TOOL_NAME_PATTERN.test(action.toolName)) {
        return { status: 'invalid', code: 'expected_actions_invalid' };
      }
      previousOrdinal = action.ordinal;
    }
  }
  const rawAssertions = record.assertions;
  const assertions: Assertion[] = [];
  if (rawAssertions !== undefined) {
    if (!Array.isArray(rawAssertions)) return { status: 'invalid', code: 'assertions_invalid' };
    if (rawAssertions.length > MAX_FORECAST_ASSERTIONS) return { status: 'invalid', code: 'too_many_assertions' };
    const seen = new Set<string>();
    for (const item of rawAssertions) {
      const parsed = validateAssertion(item);
      if (!parsed.ok) return { status: 'invalid', code: 'assertions_invalid' };
      if (seen.has(parsed.value.id)) return { status: 'invalid', code: 'assertions_invalid' };
      seen.add(parsed.value.id);
      assertions.push(parsed.value);
    }
  }
  const horizon = record.horizon as Record<string, unknown> | undefined;
  if (!horizon || typeof horizon !== 'object' || Array.isArray(horizon)
    || !['action', 'milestone', 'task'].includes(String(horizon.kind))
    || typeof horizon.ref !== 'string' || !horizon.ref.trim()
    || Object.keys(horizon).some(key => key !== 'kind' && key !== 'ref')) {
    return { status: 'invalid', code: 'horizon_invalid' };
  }
  return {
    status: 'accepted',
    forecast: {
      schemaVersion: 1,
      expectedActions: (record.expectedActions as ExpectedAction[] | undefined) ?? [],
      assertions,
      horizon: { kind: horizon.kind as ForecastEnvelope['horizon']['kind'], ref: horizon.ref },
    },
  };
}

/** Byte length in UTF-8, matching the transport budget rather than char count. */
function byteLength(text: string): number {
  return Buffer.byteLength(text, 'utf8');
}

export interface PredictionEnvelopeFilter {
  /** Feed a streamed delta; returns the text safe to show the user. */
  push(text: string): string;
  /** Flush at stream end; the machine block is never returned as visible text. */
  finish(): ForecastParseResult & { visible: string };
}

type FilterMode = 'text' | 'block' | 'discard';

interface FilterState {
  buffer: string;
  /** 0 = outside a code fence, 1 = inside; fences make tags literal text. */
  fenceDepth: 0 | 1;
  mode: FilterMode;
  accepted: ForecastEnvelope | null;
  /** First real failure wins; later blocks cannot silently replace it. */
  failure: ForecastInvalidCode | null;
  sawBlock: boolean;
  finished: boolean;
}

function updateFenceDepth(text: string, depth: 0 | 1): 0 | 1 {
  const fences = (text.match(/```/g) ?? []).length;
  return (fences % 2 === 0 ? depth : (depth === 0 ? 1 : 0)) as 0 | 1;
}

/** 1 or 2 when the text ends inside a backtick run that could become a fence. */
function trailingPartialFence(text: string): number {
  let run = 0;
  for (let index = text.length - 1; index >= 0 && text[index] === '`'; index -= 1) run += 1;
  return run > 0 && run < 3 ? run : 0;
}

/** How many trailing chars could still be the beginning of a tag. */
function longestTagPrefixSuffix(text: string): number {
  let best = 0;
  for (const tag of [OPEN_TAG, CLOSE_TAG]) {
    for (let length = Math.min(tag.length - 1, text.length); length > 0; length -= 1) {
      if (text.endsWith(tag.slice(0, length))) { best = Math.max(best, length); break; }
    }
  }
  return best;
}

function finalize(state: FilterState): ForecastParseResult {
  if (state.failure) return { status: 'invalid', code: state.failure };
  if (state.accepted) return { status: 'accepted', forecast: state.accepted };
  return state.sawBlock ? { status: 'invalid', code: 'unterminated_block' } : { status: 'absent' };
}

/**
 * Create a filter for one model round.
 *
 * `enabled: false` (legacy route) degrades to an exact pass-through: the legacy
 * stream cannot start honoring a new tag just because this module exists.
 */
export function createPredictionEnvelopeFilter(options: { enabled: boolean }): PredictionEnvelopeFilter {
  if (!options.enabled) {
    return {
      push: (text: string) => text,
      finish: () => ({ status: 'unsupported', visible: '' }),
    };
  }
  const state: FilterState = {
    buffer: '', fenceDepth: 0, mode: 'text', accepted: null, failure: null, sawBlock: false, finished: false,
  };

  function recordBlock(body: string): void {
    state.sawBlock = true;
    if (byteLength(body) > MAX_FORECAST_BLOCK_BYTES) {
      state.failure = state.failure ?? 'block_too_large';
      return;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(body);
    } catch {
      state.failure = state.failure ?? 'malformed_json';
      return;
    }
    const validated = validateForecastEnvelope(parsed);
    if (validated.status !== 'accepted') {
      state.failure = state.failure ?? validated.code ?? 'malformed_json';
      return;
    }
    if (state.accepted || state.failure) {
      // Only one top-level block may be accepted. A second complete block makes
      // the round's prediction invalid instead of silently choosing one.
      state.failure = state.failure ?? 'duplicate_block';
      return;
    }
    state.accepted = validated.forecast ?? null;
  }

  function drain(final: boolean): string {
    let visible = '';
    for (;;) {
      if (state.mode === 'discard') {
        const close = state.buffer.indexOf(CLOSE_TAG);
        if (close === -1) {
          const hold = final ? 0 : longestTagPrefixSuffix(state.buffer);
          state.buffer = final ? '' : state.buffer.slice(state.buffer.length - hold);
          return visible;
        }
        state.buffer = state.buffer.slice(close + CLOSE_TAG.length);
        state.mode = 'text';
        continue;
      }
      if (state.mode === 'block') {
        const close = state.buffer.indexOf(CLOSE_TAG);
        if (close === -1) {
          if (byteLength(state.buffer) > MAX_FORECAST_BLOCK_BYTES + OPEN_TAG.length) {
            // Keep swallowing the oversized body instead of leaking it.
            state.failure = state.failure ?? 'block_too_large';
            state.sawBlock = true;
            state.mode = 'discard';
            continue;
          }
          if (final) {
            state.sawBlock = true;
            state.failure = state.failure ?? 'unterminated_block';
            state.buffer = '';
          }
          return visible;
        }
        const body = state.buffer.slice(0, close);
        state.buffer = state.buffer.slice(close + CLOSE_TAG.length);
        state.mode = 'text';
        recordBlock(body);
        continue;
      }
      const open = state.buffer.indexOf(OPEN_TAG);
      if (open === -1) {
        const partialAtEof = final ? longestTagPrefixSuffix(state.buffer) : 0;
        if (partialAtEof > 0) {
          // A dangling partial tag at EOF is machine intent, not prose.
          state.failure = state.failure ?? 'unterminated_block';
          state.sawBlock = true;
        }
        const hold = final
          ? partialAtEof
          : Math.max(longestTagPrefixSuffix(state.buffer), trailingPartialFence(state.buffer));
        const emitEnd = state.buffer.length - hold;
        const emit = state.buffer.slice(0, emitEnd);
        state.buffer = final ? '' : state.buffer.slice(emitEnd);
        state.fenceDepth = updateFenceDepth(emit, state.fenceDepth);
        visible += emit;
        return visible;
      }
      const before = state.buffer.slice(0, open);
      visible += before;
      state.fenceDepth = updateFenceDepth(before, state.fenceDepth);
      if (state.fenceDepth === 1) {
        // Inside a code fence the tag is illustrative text: emit it literally
        // and keep scanning after it.
        visible += OPEN_TAG;
        state.buffer = state.buffer.slice(open + OPEN_TAG.length);
        continue;
      }
      state.buffer = state.buffer.slice(open + OPEN_TAG.length);
      state.mode = 'block';
    }
  }

  return {
    push(text: string): string {
      if (state.finished || !text) return '';
      state.buffer += text;
      return drain(false);
    },
    finish: (): ForecastParseResult & { visible: string } => {
      if (state.finished) return { ...finalize(state), visible: '' };
      const visible = drain(true);
      state.finished = true;
      return { ...finalize(state), visible };
    },
  };
}

/**
 * Parse a complete reply body in one call (replay/tests). The same rules apply
 * as in the streaming filter, including fence handling.
 */
export function parsePredictionEnvelope(text: string, options: { enabled: boolean }): ForecastParseResult {
  const filter = createPredictionEnvelopeFilter(options);
  filter.push(text);
  return filter.finish();
}
