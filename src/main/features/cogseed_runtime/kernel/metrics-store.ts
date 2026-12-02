/**
 * Per-round Runtime metrics (machine-private, local domain).
 *
 * The kernel had no per-round timing at all, so latency work could only be
 * inferred from tool-record timestamps. One compact JSONL line per model round
 * makes prompt size, tool count, model latency and token usage measurable
 * without touching the model-visible prompt or the protocol frames.
 *
 * No prompt or tool content is recorded: ids, counts, durations and usage only.
 */

import * as fs from 'node:fs/promises';
import * as path from 'node:path';

import { cogseedRuntimeRoot } from '../../../paths';
import { appendJsonl } from '../../../storage';
import { sanitizePromptRequestDiagnostic, type PromptRequestDiagnostic } from '../../../util/prompt-request-diagnostic';
import { createLogger } from '../../../logger';

const log = createLogger('cogseed-runtime:metrics');

export interface RuntimeRoundMetric {
  kind: 'round';
  request_diagnostic?: PromptRequestDiagnostic;
  usage_schema_version?: 2;
  request_id: string;
  runtime_session_id: string;
  trace_id?: string;
  round: number;
  prompt_chars: number;
  tool_calls: number;
  model_ms: number;
  /** Local system/tool diagnostic only; excludes history and proves no provider cache hit. */
  prompt_prefix_digest?: string;
  /** Independent of usage_schema_version; absent on legacy records (no migration). */
  prompt_prefix_digest_version?: 2;
  /** Attempts used by this round (retries included, D10/WP10). */
  model_attempts?: number;
  attempt?: number;
  phase?: 'execution' | 'wrapup';
  input_tokens?: number;
  cache_read_tokens?: number;
  cache_write_tokens?: number;
  output_tokens?: number;
  total_tokens?: number;
  agent_id?: string;
  created_at: string;
}

export function runtimeMetricsFile(uid: string): string {
  return path.join(cogseedRuntimeRoot(uid), 'metrics.jsonl');
}

export interface RuntimeToolMetric {
  kind: 'tool';
  request_id: string;
  runtime_session_id: string;
  trace_id?: string;
  round: number;
  name: string;
  tool_ms: number;
  is_error: boolean;
  created_at: string;
}

/** Best-effort: metrics must never fail a run. */
export async function appendRuntimeRoundMetric(uid: string, metric: RuntimeRoundMetric): Promise<void> {
  try {
    const file = runtimeMetricsFile(uid);
    await fs.mkdir(path.dirname(file), { recursive: true });
    // Never spread an untrusted nested event into durable metrics, even when
    // callers bypass the canonical adapter (tests / injected implementations).
    const { request_diagnostic: rawDiagnostic, ...fields } = metric;
    const diagnostic = sanitizePromptRequestDiagnostic(rawDiagnostic);
    await appendJsonl(file, { ...fields, ...(diagnostic ? { request_diagnostic: diagnostic } : {}) });
  } catch (error) {
    log.warn('runtime metric append failed', { error: (error as Error)?.message });
  }
}

/**
 * One compact line per finished runtime run: phase elapsed times, durations,
 * counters and reported usage. Same rule as the round/tool metrics — ids,
 * counts and durations only, never prompt or tool content.
 */
export interface RuntimeExecutionMetric {
  kind: 'execution';
  request_id: string;
  runtime_session_id: string;
  trace_id?: string;
  execution_route: 'legacy' | 'joint-v1';
  phase_elapsed_ms: Record<string, number>;
  model_wait_ms: number;
  sum_tool_span_ms: number;
  tool_gap_ms: number;
  total_ms: number;
  foreground_model_requests: number;
  background_model_requests: number;
  model_retries: number;
  /** Actual model invocations, including failed attempts and retries. */
  model_attempts?: number;
  tool_calls: number;
  tool_errors: number;
  tool_rejections: number;
  /** null = no production collector recorded reuse (unknown, not zero). */
  reuse_adoptions: number | null;
  max_concurrent_tools: number;
  usage_reported: boolean;
  input_tokens?: number;
  output_tokens?: number;
  cache_read_tokens?: number;
  cache_write_tokens?: number;
  created_at: string;
}

/** Best-effort, like every other metric: timing must never fail a run. */
export async function appendRuntimeExecutionMetric(uid: string, metric: RuntimeExecutionMetric): Promise<void> {
  await appendRuntimeRoundMetric(uid, metric as unknown as RuntimeRoundMetric);
}

/** One tool span per executed call, appended to the same metrics file. */
export async function appendRuntimeToolMetric(uid: string, metric: RuntimeToolMetric): Promise<void> {
  await appendRuntimeRoundMetric(uid, metric as unknown as RuntimeRoundMetric);
}
