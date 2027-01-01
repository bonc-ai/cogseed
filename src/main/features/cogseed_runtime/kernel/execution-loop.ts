import { promptRequestHash, sanitizePromptRequestDiagnostic, type PromptRequestResetReceipt, type PromptRequestDiagnostic, type PromptRequestResetReason } from '../../../util/prompt-request-diagnostic';
import { finalizePromptBlock, renderRuntimePromptRecord, renderRuntimeToolObservation as renderToolResult, RUNTIME_CONTROL_TEXT, type RuntimeCheckpointReplacement, type RuntimePromptControl, type RuntimeHistoryAuthorizer } from './prompt-transcript';
import type { RuntimePromptMessage } from './model-adapter';
import { buildProjectionControl, restorePromptEpoch, hasNewProjectionLoss, type ProjectionControl, type ProjectionLoss, type PromptProjectionReceipt } from './prompt-epoch';
import { promptScopeHash, PROMPT_RENDERER_VERSION, buildPressureCheckpoint, rawPromptSourceDigest } from './prompt-checkpoint';
import type { NativeRuntimeTurnRecord } from './session-store';
import type { RuntimeResultEvidence } from './tools/runner';
import { isToolExecutionUnconfirmed, unconfirmedToolCancellationResult } from '../../tool-execution-contract';
import { createHiddenMetadataFilter, stripHiddenMetadata } from '../../../util/hidden-metadata';
import { assembleRuntimePrompt, type AssembledRuntimeContext } from './prompt-assembler';
import { DEFAULT_RUNTIME_KERNEL_CONFIG } from './config';
import { assembleRuntimeContextForPrompt } from './context/importer';
import { loadRuntimeMemorySummary } from './memory/injector';
import type { RuntimeModelAdapter, RuntimeModelToolCall, RuntimeModelUsage } from './model-adapter';
import type { RuntimeToolRunner } from './tools/runner';
import type { RuntimeToolResult } from './tools/file-tools';
import type { RuntimeKernelEvent, RuntimeKernelRequest, RuntimeOutputSink } from './types';
import type { RuntimeSteerMessage } from '../protocol';
import { isRuntimeAborted } from './cancellation';
import { getRuntimeOpenAIToolCatalog } from './tools/catalog';
import { PROMPT_PREFIX_DIGEST_VERSION, promptPrefixDigest } from '../../../util/prompt-prefix';
import { createTranscriptGate } from './transcript-gate';
import { parseTextToolCalls } from './text-tool-calls';
import { KSTAR_FORECAST_TOOL, parseKstarForecastEnvelope, type KstarForecastEnvelope } from './kstar-forecast';
import { appendRuntimeRoundMetric, appendRuntimeToolMetric } from './metrics-store';
import { cleanupConflict } from './execution-isolation';
import { preparePriorTranscript, freezePriorTranscript } from './prompt-projection-store';
import {
  admitToolBatch, createFailureWindow, decideRetry, observeFailureWindow,
  type FailureWindowDecision, type RetryCategory,
} from '../../../util/execution-policy';
import { createLogger } from '../../../logger';
import { toolExceptionContent } from '../../../util/tool-failure-identity';
import {
  isPossibleStatusPlaceholderPrefix,
  isStatusPlaceholderText,
  type ExecutionTiming,
} from '../../../util/execution-timing';

const log = createLogger('cogseed-runtime:execution-loop');

export interface RuntimeTerminalCheckInput {
  request: RuntimeKernelRequest;
  round: number;
  replanCount: number;
  maxReplans: number;
  executedToolCalls: number;
  remainingRounds: number;
  remainingToolCalls?: number;
  finalText: string;
}

export interface RuntimeTerminalCheckResult {
  accepted: boolean;
  retryable: boolean;
  code?: string;
  feedback?: string;
  /** Optional fail-closed error when caller runs standalone without a host final gate. */
  terminalError?: { code: string; error: string };
}

export interface RuntimeExecutionLoopDeps {
  modelAdapter: RuntimeModelAdapter;
  toolRunner: RuntimeToolRunner;
  maxToolRounds: number;
  /** Optional cap on actually executed tool calls (not rounds). */
  maxToolCalls?: number;
  /** Independent read-only calls in one assistant step run in this pool. */
  maxParallelToolCalls?: number;
  /** Outer deadline for one tool call; 0 disables it. */
  toolTimeoutMs?: number;
  /** Max gap between model stream events; 0 disables it. */
  streamIdleTimeoutMs?: number;
  /** Retries for a model round that produced no text and no tool call. */
  maxModelRetries?: number;
  /** In-turn tool-history budget. Past `maxChars`, the oldest results are excerpted. */
  toolHistoryBudget?: { maxChars: number; headChars: number; tailChars: number; keepRecent: number };
  softPromptContextChars?: number;
  maxPromptContextChars?: number;
  maxMemoryInjectionChars?: number;
  contextAssembler?: (request: RuntimeKernelRequest) => Promise<AssembledRuntimeContext> | AssembledRuntimeContext;
  memoryProvider?: (request: RuntimeKernelRequest) => Promise<string | undefined> | string | undefined;
  memoryExtractor?: (input: { request: RuntimeKernelRequest; finalText: string }) => Promise<void> | void;
  /** Unified Harness lifecycle hooks (pure callbacks; kernel stays isolated from host stores). */
  beforeTool?: (input: { request: RuntimeKernelRequest; call: RuntimeModelToolCall; round: number }) => Promise<void> | void;
  afterTool?: (input: { request: RuntimeKernelRequest; call: RuntimeModelToolCall; result: RuntimeToolResult; round: number }) => Promise<void> | void;
  checkTerminal?: (input: RuntimeTerminalCheckInput) => Promise<RuntimeTerminalCheckResult | null> | RuntimeTerminalCheckResult | null;
  maxTerminalReplans?: number;
  afterTurn?: (input: { request: RuntimeKernelRequest; finalText: string; status: 'completed' | 'error' | 'cancelled' }) => Promise<void> | void;
  /** 行动前预测快照；host 决定落盘位置。预测永不阻塞执行。 */
  forecastSink?: (input: { request: RuntimeKernelRequest; envelope: KstarForecastEnvelope; frozenAt: string }) => Promise<void> | void;
  /** Local per-process timing. Only ids/counts/durations are recorded. */
  timing?: ExecutionTiming;
  /**
   * Pre-action durability barrier. Called before every mutating tool call; it
   * must resolve only after a durable intent record exists. When it rejects,
   * the tool does not run. On the joint-v1 route a missing barrier fails
   * closed for mutating tools — the event stream alone is not proof that the
   * host persisted anything before the action started (KACC-02).
   */
  intentBarrier?: (input: {
    request: RuntimeKernelRequest;
    call: RuntimeModelToolCall;
    sequence: number;
  }) => Promise<void> | void;
  /** Require pre-action durability independently of historical prediction. */
  requireIntentBarrier?: boolean;
}

export interface RuntimeExecutionLoopOptions {
  signal?: AbortSignal | null;
  priorRecords?: import('./session-store').NativeRuntimeTurnRecord[];
  /** Deprecated: partial raw history cannot prove a frozen prefix. Ignored. */
  priorRecordOffset?: number;
  /** Host-injected; never serialized into a model request. */
  drainSteer?: () => RuntimeSteerMessage[];
  onRecord?: (role: 'user' | 'assistant' | 'tool' | 'system', content: string, tool?: NativeRuntimeTurnRecord['tool'], draft?: { promptMessage?: RuntimePromptMessage; sourceRecordIds?: readonly number[]; projectionRole?: 'observation' | 'control' }, metadata?: { control?: RuntimePromptControl; projectionControl?: ProjectionControl }) => Promise<NativeRuntimeTurnRecord | void> | NativeRuntimeTurnRecord | void;
}

function eventBase(request: RuntimeKernelRequest): Pick<RuntimeKernelEvent, 'requestId' | 'runtimeSessionId'> {
  return { requestId: request.requestId, runtimeSessionId: request.runtimeSessionId };
}

const MODEL_STREAM_IDLE = Symbol('model-stream-idle');

/** A model that stops emitting events must not own the turn. Races one
 * `iterator.next()` against the configured idle gap; a late rejection after
 * the timeout is observed here so it cannot become an unhandled rejection. */
async function nextModelEvent<T>(
  iterator: AsyncIterator<T>,
  timeoutMs: number,
  signal?: AbortSignal | null,
): Promise<IteratorResult<T> | typeof MODEL_STREAM_IDLE> {
  const pending = iterator.next();
  pending.catch(() => {});
  let timer: NodeJS.Timeout | null = null;
  const idle = new Promise<typeof MODEL_STREAM_IDLE>((resolve) => {
    if (timeoutMs <= 0) return;
    timer = setTimeout(() => resolve(MODEL_STREAM_IDLE), timeoutMs);
    timer.unref?.();
  });
  let onAbort: (() => void) | undefined;
  const cancelled = new Promise<IteratorResult<T>>(resolve => {
    onAbort = () => resolve({ done: true, value: undefined });
    if (signal?.aborted) onAbort();
    else signal?.addEventListener('abort', onAbort, { once: true });
  });
  try {
    return await Promise.race([pending, idle, cancelled]);
  } finally {
    if (timer) clearTimeout(timer);
    if (onAbort) signal?.removeEventListener('abort', onAbort);
  }
}

function pause(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}

/**
 * Tools that only read state. Everything else — file writes, shell, skill
 * scripts, connector calls, delegation, approval round-trips — is a barrier:
 * it may mutate the workspace or the outside world, so it never shares a
 * batch with a call whose result could depend on it.
 */
const PARALLEL_SAFE_TOOLS: ReadonlySet<string> = new Set([
  'stat_file',
  'read_file',
  'search_files',
  'grep_files',
  'list_connector_tools',
  'search_mate_kb',
  'read_mate_kb',
  'ontology_graph_read',
  'office_read',
  'browser_snapshot',
  'cogseed_tasks',
]);

export function isParallelSafeRuntimeTool(name: string): boolean {
  return PARALLEL_SAFE_TOOLS.has(name);
}

/** Read-only effects and parallel scheduling are deliberately separate. Result
 * reads share a serial token ledger but never acquire mutation intent/unknown. */
export function isReadOnlyRuntimeTool(name: string): boolean {
  return isParallelSafeRuntimeTool(name) || name === 'tool_result_search' || name === 'tool_result_read_chunk';
}

/** Run a bounded pool, preserving input order in the returned array. */
async function runBounded<T, R>(
  items: readonly T[],
  limit: number,
  run: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let cursor = 0;
  const workers = Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, async () => {
    while (true) {
      const index = cursor;
      cursor += 1;
      if (index >= items.length) return;
      results[index] = await run(items[index]);
    }
  });
  await Promise.all(workers);
  return results;
}

export async function* runRuntimeExecutionLoop(
  request: RuntimeKernelRequest,
  deps: RuntimeExecutionLoopDeps,
  options: RuntimeExecutionLoopOptions = {},
): AsyncGenerator<RuntimeKernelEvent, void, unknown> {
  const transcript = createTranscriptState(request, deps, options);
  const turn = yield* prepareRuntimeTurn(request, deps, options, transcript);
  if (!turn) return;
  const tools = createToolPipeline(request, deps, transcript, turn);

  const confirmation = yield* resumeConfirmation(request, transcript, turn, tools);
  if (!confirmation) return;
  for (let round = 0; round <= deps.maxToolRounds + 1; round += 1) {
    const step = yield* startRuntimeRound(request, deps, round, transcript, turn);
    if (!step) return;
    while (!step.streamFinished) {
      const attempt = await openModelAttempt(request, deps, transcript, turn);
      const outcome = yield* consumeModelAttempt(request, round, transcript, turn, step, attempt);
      if (!outcome) return;
      const retry = yield* retryModelAttempt(request, step, outcome);
      if (!retry) return;
      if (retry === 'done') break;
    }

    const decision = yield* decideRoundOutcome(request, deps, round, transcript, turn, confirmation, step);
    if (!decision) return;
    if (decision === 'retry') continue;

    if (!(yield* executeRoundTools(request, deps, round, transcript, turn, tools, confirmation, step))) return;
  }
}

type RuntimeStageResult<T> = T extends (...args: never[]) => AsyncGenerator<unknown, infer R, unknown> ? R : never;

function createTranscriptState(
  request: RuntimeKernelRequest,
  deps: RuntimeExecutionLoopDeps,
  options: RuntimeExecutionLoopOptions,
) {
  const rawRows = [...(options.priorRecords ?? [])];
  const evidenceRows: NativeRuntimeTurnRecord[] = [];
  const diagnosticResetReasons = new Set<PromptRequestResetReason>();
  const diagnosticResetHistory: PromptRequestResetReceipt[] = [];
  const rememberDiagnosticReset = (control: ProjectionControl, recoveringInvalidPrefix = false): PromptRequestResetReason | undefined => {
    // Old accepted ancestors before an invalidated prefix are not new reasons.
    // Keep only the validated recovery segment; never hash the changing raw tail.
    if (recoveringInvalidPrefix) diagnosticResetHistory.length = 0;
    const reason = control.reason === 'pressure_checkpoint' || control.reason === 'prune' ? 'checkpoint_compacted'
      : control.reason === 'projection_changed' ? 'source_changed' : control.reason;
    const diagnosticReason = ['scope_changed', 'source_changed', 'renderer_changed', 'legacy_projection', 'checkpoint_compacted'].includes(reason)
      ? reason as PromptRequestResetReason : undefined;
    diagnosticResetHistory.push({ checkpointEpoch: control.epoch, controlDigest: promptRequestHash(control),
      ...(diagnosticReason ? { reason: diagnosticReason } : {}) });
    return diagnosticReason;
  };
  // Reuse the epoch validator's accepted controls, including resets persisted by
  // a cancelled earlier task. Actual provider submission decides consumption;
  // neither a new runner nor unverified raw controls establish a new baseline.
  let epochState = restorePromptEpoch(rawRows, rememberDiagnosticReset);
  let projectionReceipt: PromptProjectionReceipt | undefined = epochState.projection;
  const scopeHash = promptScopeHash(request);
  let toolObservationCount = 0;
  let activeSources: number[] = [];
  let lastRecordPersisted = false;
  const record: NonNullable<RuntimeExecutionLoopOptions['onRecord']> = async (role, content, tool, draft, metadata) => {
    const sourceRecordIds = draft?.sourceRecordIds ?? [...activeSources];
    const stamped = await options.onRecord?.(role, content, tool, { ...draft, sourceRecordIds }, metadata);
    lastRecordPersisted = !!stamped;
    // Fixed-clock builder is only a pure-loop/old-mock compatibility path.
    // Production SessionRunner always returns its atomically appended record.
    let row: NativeRuntimeTurnRecord = stamped || { type: 'turn' as const, request_id: request.requestId, role, content,
      created_at: '1970-01-01T00:00:00.000Z', prompt_scope_hash: scopeHash,
      ...(tool ? { tool } : {}), ...(metadata?.control ? { control: metadata.control } : {}),
      ...(metadata?.projectionControl ? { projection_control: metadata.projectionControl } : {}) };
    const message = draft?.promptMessage ?? renderRuntimePromptRecord(row);
    if (!stamped && message) row = finalizePromptBlock(row, message, sourceRecordIds);
    rawRows.push(row);
    if (row.tool) { toolObservationCount += 1; evidenceRows.push(row); activeSources.push(rawRows.length - 1); }
    return row;
  };
  const controlRecord = (kind: RuntimePromptControl['kind'], text: string) => record('system', text, undefined,
    { projectionRole: 'control', promptMessage: { role: 'user', content: text } }, { control: { kind, version: 1 } });
  const takeSteers = (): RuntimeSteerMessage[] => {
    try {
      return (options.drainSteer?.() ?? [])
        .filter((message): message is RuntimeSteerMessage => Boolean(message)
          && typeof message.id === 'string' && typeof message.content === 'string' && Boolean(message.content.trim()))
        .map(message => ({ id: message.id, content: message.content.trim() }));
    } catch {
      return [];
    }
  };
  const consumeSteers = async function* (messages: RuntimeSteerMessage[]): AsyncGenerator<RuntimeKernelEvent> {
    for (const message of messages) {
      await record('user', message.content);
      yield { type: 'steer_consumed' as const, ...eventBase(request), metadata: { steer_id: message.id } };
    }
  };
  const advanceEpoch = async (reason: string, losses: readonly ProjectionLoss[], replacement?: RuntimeCheckpointReplacement | null) => {
    if (!options.onRecord && !deps.toolRunner.beginModelStep && !replacement) return; // historical mock compatibility
    if (!options.onRecord) throw new Error('E_RESULT_EPOCH_PERSIST_REQUIRED');
    const control = buildProjectionControl(rawRows, epochState, { reason, scopeHash, losses, projection: projectionReceipt, replacement });
    await record('system', '', undefined, undefined, { projectionControl: control });
    if (!lastRecordPersisted && (deps.toolRunner.beginModelStep || replacement)) throw new Error('E_RESULT_EPOCH_PERSIST_REQUIRED');
    // New heads use the same accepted observer as restart recovery, rather
    // than treating an unvalidated candidate as an ancestry proof.
    restorePromptEpoch(rawRows, (accepted, recoveringInvalidPrefix) => {
      if (accepted.throughRawRecord !== control.throughRawRecord) return;
      const diagnosticReason = rememberDiagnosticReset(accepted, recoveringInvalidPrefix);
      if (diagnosticReason) diagnosticResetReasons.add(diagnosticReason);
    });
    epochState = { epoch: control.epoch, losses: control.losses, scopeHash, invalid: false, projection: control.projection, replacement: control.replacement };
  };
  const signal = options.signal ?? null;
  const authorizeHistory: RuntimeHistoryAuthorizer | undefined = deps.toolRunner.authorizeHistorySources ? async (sources, sourceSignal) => {
    const controller = new AbortController();
    const authoritySignal = sourceSignal ? AbortSignal.any([sourceSignal, controller.signal]) : controller.signal;
    let timer: NodeJS.Timeout | undefined;
    let abort: (() => void) | undefined;
    try {
      const pending = deps.toolRunner.authorizeHistorySources!(sources, authoritySignal);
      const stopped = new Promise<null>(resolve => {
        abort = () => resolve(null);
        if (authoritySignal.aborted) abort();
        else authoritySignal.addEventListener('abort', abort, { once: true });
        const timeout = deps.toolTimeoutMs ?? DEFAULT_RUNTIME_KERNEL_CONFIG.toolTimeoutMs;
        if (timeout > 0) timer = setTimeout(() => controller.abort(), timeout);
      });
      return await Promise.race([pending, stopped]);
    } catch { return null; }
    finally {
      if (timer) clearTimeout(timer);
      if (abort) authoritySignal.removeEventListener('abort', abort);
    }
  } : undefined;
  return {
    signal, authorizeHistory, evidenceRows, rawRows, scopeHash, advanceEpoch, record, controlRecord,
    takeSteers, consumeSteers, diagnosticResetReasons, diagnosticResetHistory,
    get projectionReceipt() { return projectionReceipt; },
    set projectionReceipt(value: typeof projectionReceipt) { projectionReceipt = value; },
    get activeSources() { return activeSources; },
    set activeSources(value: typeof activeSources) { activeSources = value; },
    get epochState() { return epochState; },
    get toolObservationCount() { return toolObservationCount; },
  };
}

async function* prepareRuntimeTurn(
  request: RuntimeKernelRequest,
  deps: RuntimeExecutionLoopDeps,
  options: RuntimeExecutionLoopOptions,
  transcript: Awaited<ReturnType<typeof createTranscriptState>>,
) {
  const {
    signal, authorizeHistory, evidenceRows, rawRows, scopeHash, advanceEpoch, record, controlRecord
  } = transcript;
  if (isRuntimeAborted(signal)) {
    yield { type: 'cancelled' as const, ...eventBase(request), metadata: { code: 'aborted' } };
    return;
  }

  const contextStartedAt = performance.now();
  const timing = deps.timing;
  timing?.mark('received');
  const assembledContext = deps.contextAssembler
    ? await deps.contextAssembler(request)
    : await assembleRuntimeContextForPrompt(request, {
      maxPromptContextChars: deps.maxPromptContextChars ?? DEFAULT_RUNTIME_KERNEL_CONFIG.maxPromptContextChars,
    });
  const contextMs = Math.round(performance.now() - contextStartedAt);
  const memoryStartedAt = performance.now();
  timing?.mark('context_assembled');
  const memorySummary = request.serviceExecution ? undefined : deps.memoryProvider
    ? await deps.memoryProvider(request)
    : await loadRuntimeMemorySummary(request.userId, {
      agentId: request.agentId,
      maxChars: deps.maxMemoryInjectionChars ?? DEFAULT_RUNTIME_KERNEL_CONFIG.maxMemoryInjectionChars,
    });
  const memoryMs = Math.round(performance.now() - memoryStartedAt);
  timing?.mark('memory_loaded');
  const prompt = assembleRuntimePrompt({
    request,
    context: assembledContext,
    memorySummary,
  });
  timing?.mark('prompt_assembled');
  const preparedPrior = await preparePriorTranscript(request, options.priorRecords ?? [], authorizeHistory, signal);
  yield { type: 'started' as const, ...eventBase(request), metadata: { contextMs, memoryMs, knowledgeMs: 0, ...(preparedPrior.resetReason ? {
    code: 'checkpoint_reset', reason: preparedPrior.resetReason, reasons: preparedPrior.resetReasons,
    omittedRecords: preparedPrior.omittedCount,
  } : {}) } };
  transcript.projectionReceipt = { rendererVersion: PROMPT_RENDERER_VERSION, throughRawRecord: preparedPrior.rawCursor, omittedRawIndices: preparedPrior.omittedRawIndices, invalidatedRawIndices: preparedPrior.invalidatedRawIndices };
  const priorRecords = preparedPrior.records;
  evidenceRows.unshift(...priorRecords);
  transcript.activeSources = preparedPrior.replayRawIndices.filter(i => rawRows[i].tool);
  const priorLosses: ProjectionLoss[] = preparedPrior.omittedRawIndices.map(rawIndex => ({ rawIndex, retainedChars: 0 }));
  const reset = transcript.epochState.invalid ? 'source_changed'
    : transcript.epochState.scopeHash && transcript.epochState.scopeHash !== scopeHash ? 'scope_changed'
    : preparedPrior.authorityChanged ? 'scope_changed'
    : preparedPrior.resetReasons.find(reason => ['source_changed', 'renderer_changed', 'projection_changed', 'legacy_projection'].includes(reason));
  if (reset || hasNewProjectionLoss(transcript.epochState, priorLosses)) await advanceEpoch(reset ?? 'scope_changed', priorLosses, null);
  await freezePriorTranscript(preparedPrior);
  await record('system', prompt.system);
  await record('user', request.task, undefined, { promptMessage: { role: 'user', content: prompt.user } });
  if (preparedPrior.omittedCount > 0) await controlRecord('history_reset', RUNTIME_CONTROL_TEXT.history_reset);
  const historyBudget = deps.toolHistoryBudget ?? {
    maxChars: DEFAULT_RUNTIME_KERNEL_CONFIG.maxToolHistoryChars,
    headChars: DEFAULT_RUNTIME_KERNEL_CONFIG.toolHistoryHeadChars,
    tailChars: DEFAULT_RUNTIME_KERNEL_CONFIG.toolHistoryTailChars,
    keepRecent: DEFAULT_RUNTIME_KERNEL_CONFIG.toolHistoryKeepRecent,
  };
  const transcriptGate = createTranscriptGate(request);
  for (const row of priorRecords) {
    if (row.tool) transcriptGate.restore(row.tool.name, row.tool.input, row.tool.result);
  }
  const failureWindow = createFailureWindow();
  let failureTrip: FailureWindowDecision & { tripped: true } | null = null;
  const noteToolResult = (call: RuntimeModelToolCall, result: RuntimeToolResult): void => {
    const decision = observeFailureWindow(failureWindow, {
      tool: call.name, input: call.arguments, workingDir: request.workingDir,
      isError: result.isError === true, content: result.content,
    });
    if (decision.tripped) failureTrip = decision;
  };
  const budgets = [deps.maxToolCalls, request.maxToolCalls].filter((value): value is number => value !== undefined);
  const toolCallBudget = budgets.length ? Math.min(...budgets) : undefined;
  const maxTerminalReplans = Math.max(0, Math.trunc(deps.maxTerminalReplans ?? 2));
  // Independent reads in one assistant step run in a bounded pool; a call
  // that can mutate state is a barrier. Results, history and emitted events
  // stay in model order, so replay and the tool-receipt gates are unchanged.
  // Before this, a step with four independent reads paid four round-trips
  // serially — the dominant tool-side cost in measured meeting-agent turns.
  const maxParallel = deps.maxParallelToolCalls ?? DEFAULT_RUNTIME_KERNEL_CONFIG.maxParallelToolCalls;
  const toolTimeoutMs = deps.toolTimeoutMs ?? DEFAULT_RUNTIME_KERNEL_CONFIG.toolTimeoutMs;
  const timeoutResult = (call: RuntimeModelToolCall): RuntimeToolResult => ({
    content: `[E_RUNTIME_TOOL_TIMEOUT] ${call.name} exceeded the ${Math.round(toolTimeoutMs / 1000)}s per-call deadline. The result is unavailable; do not automatically repeat an action with unconfirmed side effects.`,
    isError: true,
    ...(!isReadOnlyRuntimeTool(call.name) ? { execution: { outcome: 'unknown' as const, reasonCode: 'runtime_tool_timeout' as const } } : {}),
  });
  const progress: {
    lastToolFinishedAt: number | null;
    messages: RuntimePromptMessage[];
  } = {
    // Wall-clock instant the last tool finished, used to measure the gap until
    // the next model dispatch (tool idle time).
    lastToolFinishedAt: null,
    messages: [],
  };
  return {
    ...progress,
    // A reasoning model can spend a whole round thinking and return no content
    // and no tool call. Completing on that leaves the user with no reply at all.
    emptyRetried: false,
    executedToolCalls: 0,
    firstActionMarked: false,
    firstDispatchMarked: false,
    firstProgressOutputMarked: false,
    firstUsefulOutputMarked: false,
    firstVisibleTextMarked: false,
    // Actual in-flight tool count, shared by the sequential and pooled paths.
    // The pool's configured size is an upper bound, not an observation.
    inFlightTools: 0,
    // Monotonic per-run intent sequence; the barrier writes it durably before
    // the action starts.
    intentSequence: 0,
    message: prompt.user,
    replanCount: 0,
    wrappingUp: false,
    timing, toolTimeoutMs, timeoutResult, priorRecords, transcriptGate, toolCallBudget, noteToolResult,
    prompt, historyBudget, maxTerminalReplans, maxParallel,
    get failureTrip() { return failureTrip; },
  };
}

function createToolPipeline(
  request: RuntimeKernelRequest,
  deps: RuntimeExecutionLoopDeps,
  transcript: Awaited<ReturnType<typeof createTranscriptState>>,
  turn: NonNullable<RuntimeStageResult<typeof prepareRuntimeTurn>>,
) {
  const { signal } = transcript;
  const { timing, toolTimeoutMs, timeoutResult } = turn;
  const runToolCall = async (
    call: RuntimeModelToolCall,
    round: number,
    onOutput?: RuntimeOutputSink,
  ): Promise<RuntimeToolResult> => {
    if (timing && !turn.firstActionMarked) {
      timing.mark('first_action');
      turn.firstActionMarked = true;
    }
    turn.inFlightTools += 1;
    const concurrentAtStart = turn.inFlightTools;
    const startedAt = Date.now();
    const record = async (result: RuntimeToolResult): Promise<RuntimeToolResult> => {
      timing?.recordToolCall({
        durationMs: Date.now() - startedAt,
        isError: result.isError === true,
        concurrent: concurrentAtStart,
      });
      await appendRuntimeToolMetric(request.userId, {
        kind: 'tool',
        request_id: request.requestId,
        runtime_session_id: request.runtimeSessionId,
        ...(request.traceId ? { trace_id: request.traceId } : {}),
        round,
        name: call.name,
        tool_ms: Date.now() - startedAt,
        is_error: result.isError === true,
        created_at: new Date().toISOString(),
      });
      return result;
    };
    const controller = new AbortController();
    const forwardAbort = () => controller.abort();
    if (signal) {
      if (signal.aborted) controller.abort();
      else signal.addEventListener('abort', forwardAbort, { once: true });
    }
    let timedOut = false;
    let handedOff = false;
    const cancellationResult = (): RuntimeToolResult => handedOff && !isReadOnlyRuntimeTool(call.name)
      ? unconfirmedToolCancellationResult()
      : { content: '[E_RUNTIME_TOOL_CANCELLED] The task was cancelled; this call is incomplete.', isError: true };
    let onToolAbort: (() => void) | undefined;
    let timer: NodeJS.Timeout | null = null;
    try {
      if (controller.signal.aborted) return await record(cancellationResult());
      if (deps.beforeTool) {
        try {
          await deps.beforeTool({ request, call, round });
        } catch {
          // Observation/pre-tool hooks must never break execution.
        }
      }
      turn.executedToolCalls += 1;
      // Handoff is not a provider dispatch ACK. Until the runner supplies an
      // authoritative result, cancellation of a mutating attempt is unknown.
      handedOff = true;
      const running = deps.toolRunner.run(call.name, call.arguments, {
        signal: controller.signal,
        ...(onOutput ? { onOutput: (stream, text) => { if (!controller.signal.aborted) onOutput(stream, text); } } : {}),
      });
      // A tool that ignores the abort signal must not own the turn: race the
      // real call against the deadline so the loop always moves on. The
      // abandoned call keeps its own lifecycle and its late failure is
      // observed here rather than surfacing as an unhandled rejection.
      running.catch(() => {});
      const deadline = new Promise<never>((_, reject) => {
        if (toolTimeoutMs <= 0) return;
        timer = setTimeout(() => {
          timedOut = true;
          controller.abort();
          reject(new Error('tool deadline exceeded'));
        }, toolTimeoutMs);
      });
      const cancelled = new Promise<RuntimeToolResult>(resolve => {
        onToolAbort = () => resolve(cancellationResult());
        if (controller.signal.aborted) onToolAbort();
        else controller.signal.addEventListener('abort', onToolAbort, { once: true });
      });
      const result = await Promise.race([running, deadline, cancelled]);
      return await record(timedOut ? timeoutResult(call) : result);
    } catch (error) {
      if (timedOut) return await record(timeoutResult(call));
      if (controller.signal.aborted) return await record(cancellationResult());
      return await record({
        content: toolExceptionContent(error, call.name),
        isError: true,
      });
    } finally {
      if (timer) clearTimeout(timer);
      signal?.removeEventListener('abort', forwardAbort);
      if (onToolAbort) controller.signal.removeEventListener('abort', onToolAbort);
      turn.inFlightTools -= 1;
      turn.lastToolFinishedAt = Date.now();
    }
  };
  const intentRefusal = (call: RuntimeModelToolCall, reason: string): RuntimeToolResult => ({
    content: `[E_KSTAR_INTENT_BARRIER] ${call.name} was not executed: ${reason}`,
    isError: true,
  });
  // Set when an abort was accepted while waiting for the durable intent. The
  // tool must not start afterwards (recheck R-02), and the loop must end as
  // cancelled instead of issuing more calls.
  let cancelledDuringBarrier = false;
  const awaitBarrierWithDeadline = async (pending: Promise<unknown>): Promise<void> => {
    let timer: NodeJS.Timeout | null = null;
    let onAbort: (() => void) | undefined;
    const cancelled = new Promise<never>((_, reject) => {
      onAbort = () => reject(new Error('intent barrier cancelled'));
      if (signal?.aborted) onAbort();
      else signal?.addEventListener('abort', onAbort, { once: true });
    });
    const deadline = new Promise<never>((_, reject) => {
      if (toolTimeoutMs <= 0) return;
      timer = setTimeout(() => reject(new Error('intent barrier deadline exceeded')), toolTimeoutMs);
      timer.unref?.();
    });
    try {
      await Promise.race([pending, deadline, cancelled]);
    } finally {
      if (timer) clearTimeout(timer);
      if (onAbort) signal?.removeEventListener('abort', onAbort);
    }
  };
  const runWithIntentBarrier = async (
    call: RuntimeModelToolCall,
    round: number,
    onOutput?: RuntimeOutputSink,
  ): Promise<RuntimeToolResult> => {
    if (isRuntimeAborted(signal)) {
      cancelledDuringBarrier = true;
      return intentRefusal(call, 'the run was cancelled before this action started');
    }
    if (isReadOnlyRuntimeTool(call.name)) return await runToolCall(call, round);
    // WP1/D02: a workspace with an orphan whose cleanup is unproven must fail
    // fast for conflicting mutations, not race the orphan.
    let conflict;
    try {
      conflict = await cleanupConflict(request.userId,
        request.workingDir || request.writableRoots[0] || request.readOnlyRoots[0]);
    } catch {
      return { content: '[E_RUNTIME_ISOLATION_UNAVAILABLE] Cleanup state could not be verified; this action was not executed.', isError: true };
    }
    if (conflict) {
      return {
        content: `[E_EXECUTION_CLEANUP_PENDING] ${call.name} was not executed: a previous ${conflict.executionId} in this workspace still has ${conflict.cleanup} cleanup (${conflict.reason}). Confirm it is stopped before writing again.`,
        isError: true,
      };
    }
    if (isRuntimeAborted(signal)) {
      cancelledDuringBarrier = true;
      return intentRefusal(call, 'the run was cancelled before this action started');
    }
    if (!deps.intentBarrier) {
      if (deps.requireIntentBarrier) {
        return intentRefusal(call, 'no durable intent barrier is available for a mutating action on this route');
      }
    } else {
      turn.intentSequence += 1;
      try {
        // The per-call deadline covers the barrier wait as well: a hung
        // durability write must not own the turn.
        const pendingBarrier = Promise.resolve(
          deps.intentBarrier({ request, call, sequence: turn.intentSequence }),
        );
        pendingBarrier.catch(() => {});
        await awaitBarrierWithDeadline(pendingBarrier);
      } catch (error) {
        if (isRuntimeAborted(signal)) {
          cancelledDuringBarrier = true;
          return intentRefusal(call, 'the run was cancelled while recording intent');
        }
        return intentRefusal(call, error instanceof Error ? error.message : String(error));
      }
    }
    // An accepted cancel wins over an intent that just became durable: do not
    // start the side effect, even if the tool would ignore the abort signal.
    if (isRuntimeAborted(signal)) {
      cancelledDuringBarrier = true;
      return intentRefusal(call, 'the run was cancelled before this action started');
    }
    return await runToolCall(call, round, onOutput);
  };

  async function* runShellWithOutput(call: RuntimeModelToolCall, round: number): AsyncGenerator<RuntimeKernelEvent, RuntimeToolResult> {
    const queue: RuntimeKernelEvent[] = [];
    let remaining = 8192;
    let remainingChunks = 48;
    let truncated = false;
    let closed = false;
    let wake: (() => void) | undefined;
    const running = runWithIntentBarrier(call, round, (stream, text) => {
      if (closed || signal?.aborted || truncated || !text) return;
      const visible = remainingChunks ? text.slice(0, remaining) : '';
      truncated = visible.length < text.length;
      remaining -= visible.length;
      remainingChunks -= 1;
      queue.push({ type: 'tool_output', ...eventBase(request), text: visible,
        metadata: { id: call.id, stream, ...(truncated ? { truncated } : {}) } });
      wake?.();
    }).finally(() => { closed = true; wake?.(); });
    void running.catch(() => undefined);
    try {
      while (!signal?.aborted && (!closed || queue.length)) {
        const event = queue.shift();
        if (event) yield event;
        else await new Promise<void>(resolve => { wake = resolve; });
      }
      return await running;
    } finally {
      closed = true;
    }
  }
  return {
    runWithIntentBarrier, runShellWithOutput,
    get cancelledDuringBarrier() { return cancelledDuringBarrier; },
    set cancelledDuringBarrier(value: typeof cancelledDuringBarrier) { cancelledDuringBarrier = value; },
  };
}

async function* resumeConfirmation(
  request: RuntimeKernelRequest,
  transcript: Awaited<ReturnType<typeof createTranscriptState>>,
  turn: NonNullable<RuntimeStageResult<typeof prepareRuntimeTurn>>,
  tools: Awaited<ReturnType<typeof createToolPipeline>>,
) {
  const { signal, record, controlRecord } = transcript;
  const { priorRecords, transcriptGate, toolCallBudget, noteToolResult } = turn;
  const { runWithIntentBarrier } = tools;
  // A confirmation continuation has exact host-owned source and candidates.
  // Apply that snapshot before asking the model to plan again. The host tool
  // still requires the scoped human token; prose cannot grant approval.
  const pending = new Map<string, NonNullable<import('./session-store').NativeRuntimeTurnRecord['tool']>>();
  for (const row of priorRecords) {
    const tool = row.tool;
    if (!tool?.result.correction) continue;
    const key = JSON.stringify([tool.result.correction.docId, tool.result.correction.sourceHash]);
    if (tool.result.correction.state === 'needs_confirmation') pending.set(key, tool);
    if (tool.result.correction.state === 'applied') pending.delete(key);
  }
  // Set when the host still holds undecided items after replaying the user's
  // decision. The Agent then reads the human reply and asks about what is
  // left, instead of the host repeating the same blocked notice verbatim.
  let awaitingConfirmation: string | undefined;
  for (const tool of pending.values()) {
    const call = { id: `resume-correction-${transcript.toolObservationCount}`, name: 'transcript_glossary_apply', arguments: tool.input };
    yield { type: 'tool_call' as const, ...eventBase(request), metadata: { id: call.id, name: call.name, arguments: call.arguments } };
    const pre = transcriptGate.before(call.name, call.arguments);
    const result = pre ?? (toolCallBudget !== undefined && turn.executedToolCalls >= toolCallBudget
      ? { content: '[E_TOOL_CALL_BUDGET] This continuation was not executed: the run budget is exhausted.', isError: true }
      : await runWithIntentBarrier(call, 0));
    if (toolCallBudget !== undefined && turn.executedToolCalls >= toolCallBudget) turn.wrappingUp = true;
    if (isRuntimeAborted(signal)) {
      yield { type: 'cancelled' as const, ...eventBase(request), metadata: { code: 'aborted' } };
      return;
    }
    noteToolResult(call, result);
    transcriptGate.after(call.name, call.arguments, result);
    const rendered = renderToolResult(call, result);
    await record('tool', rendered, { call_id: call.id, name: call.name, input: call.arguments, result });
    yield { type: 'tool_result' as const, ...eventBase(request), text: result.content, metadata: { id: call.id, name: call.name, isError: !!result.isError, ...(result.execution ? { execution: result.execution } : {}) } };
    if (result.isError && /^\[(?:E_RUNTIME_ISOLATION_UNAVAILABLE|E_EXECUTION_CLEANUP_PENDING|E_RUNTIME_CLEANUP_PENDING)\]/.test(result.content)) {
      yield { type: 'error' as const, ...eventBase(request), error: result.content, metadata: { code: 'execution_cleanup_pending' } };
      return;
    }
    if (isToolExecutionUnconfirmed(result.execution)) {
      yield { type: 'error' as const, ...eventBase(request),
        error: 'The correction action outcome is unconfirmed; inspect its receipt before repeating it.',
        metadata: { code: 'tool_execution_unconfirmed', incomplete: true, tool: call.name } };
      return;
    }
    if (result.correction?.state === 'needs_confirmation') {
      awaitingConfirmation = result.correction.confirmationItems?.length
        ? result.correction.confirmationItems.map(item => `- 「${item.wrong}」 → 「${item.correct}」 (${item.count})\n  ${item.context}`).join('\n')
        : result.content;
      continue;
    }
    if (result.correction?.state === 'blocked') {
      yield { type: 'error' as const, ...eventBase(request), error: result.correction.confirmationItems?.length
        ? result.correction.confirmationItems.map(item => `- 「${item.wrong}」 → 「${item.correct}」 (${item.count})\n  ${item.context}`).join('\n')
        : result.content,
        metadata: { code: 'transcript_correction_incomplete' } };
      return;
    }
  }
  const awaitingNote = awaitingConfirmation ? [
    'Some correction items are still undecided: the user\'s latest message did not settle them in a form the host can apply.',
    'Read that message. Where the user stated the right form of a term as a lasting rule, you may record it with transcript_glossary_upsert.',
    'You cannot approve card items yourself, and must not call transcript_glossary_apply again in this turn or write minutes.',
    'End your turn with a short reply in the user\'s language: acknowledge what they said, then ask only about the undecided items.',
    'If their intent is clear, quote back the exact reply that encodes it, naming each item, for example 「ok 不改，其他都改」, and ask them to send exactly that or tick the card. A bare 「确认」 no longer approves anything here.',
  ].join(' ') : '';
  if (awaitingNote) await controlRecord('confirmation', awaitingNote);
  if (turn.wrappingUp) await controlRecord('budget', RUNTIME_CONTROL_TEXT.budget);
  return { awaitingConfirmation };
}

async function* startRuntimeRound(
  request: RuntimeKernelRequest,
  deps: RuntimeExecutionLoopDeps,
  round: number,
  transcript: Awaited<ReturnType<typeof createTranscriptState>>,
  turn: NonNullable<RuntimeStageResult<typeof prepareRuntimeTurn>>,
) {
  const { signal, takeSteers, consumeSteers, record } = transcript;
  const { timing } = turn;
  if (isRuntimeAborted(signal)) {
    yield { type: 'cancelled' as const, ...eventBase(request), metadata: { code: 'aborted' } };
    return;
  }
  const roundSteers = takeSteers();
  if (roundSteers.length) yield* consumeSteers(roundSteers);
  const modelErrorMetadata = (code: string | undefined) => turn.wrappingUp
    ? { code: 'tool_call_limit', incomplete: true, reason: code ?? 'wrapup_error' }
    : { code };
  let finalText = '';
  let acceptedTextRecorded = false;
  let recordFailure: unknown;
  const persistAcceptedText = async () => {
    const text = stripHiddenMetadata(finalText);
    if (!acceptedTextRecorded && text.trim()) {
      try { await record('assistant', text); } catch (error) { recordFailure = error; throw error; }
      acceptedTextRecorded = true;
    }
  };
  const textFilter = createHiddenMetadataFilter();
  const toolCalls: RuntimeModelToolCall[] = [];
  const forecastCalls: RuntimeModelToolCall[] = [];

  if (round > 0 && turn.lastToolFinishedAt !== null) {
    timing?.recordToolGap(Date.now() - turn.lastToolFinishedAt);
    turn.lastToolFinishedAt = null;
  }
  const streamIdleTimeoutMs = deps.streamIdleTimeoutMs ?? DEFAULT_RUNTIME_KERNEL_CONFIG.streamIdleTimeoutMs;
  const maxModelRetries = deps.maxModelRetries ?? DEFAULT_RUNTIME_KERNEL_CONFIG.maxModelRetries;
  const progress: {
    commitAnswerOutput: (() => void) | undefined;
    commitProgressOutput: (() => void) | undefined;
    commitUsefulOutput: (() => void) | undefined;
  } = {
    commitAnswerOutput: undefined,
    commitProgressOutput: undefined,
    commitUsefulOutput: undefined,
  };
  return {
    ...progress,
    modelAttempt: 0,
    streamFinished: false,
    visibleText: '',
    toolCalls, forecastCalls, maxModelRetries, streamIdleTimeoutMs, persistAcceptedText,
    modelErrorMetadata, textFilter,
    get finalText() { return finalText; },
    set finalText(value: typeof finalText) { finalText = value; },
    get recordFailure() { return recordFailure; },
  };
}

async function openModelAttempt(
  request: RuntimeKernelRequest,
  deps: RuntimeExecutionLoopDeps,
  transcript: Awaited<ReturnType<typeof createTranscriptState>>,
  turn: NonNullable<RuntimeStageResult<typeof prepareRuntimeTurn>>,
) {
  const {
    diagnosticResetReasons, signal, rawRows, authorizeHistory, evidenceRows, advanceEpoch,
    controlRecord, scopeHash, diagnosticResetHistory
  } = transcript;
  const { timing, prompt, historyBudget } = turn;
  // FK-18: `first_dispatch` is the start of the model invocation itself.
  // Marking it on the first delta conflated provider thinking with app
  // preparation, and a tool-only round never marked it at all.
  if (!turn.firstDispatchMarked) {
    timing?.mark('first_dispatch');
    turn.firstDispatchMarked = true;
  }
  // Each attempt owns an AbortController: a retry must abort the abandoned
  // request instead of leaving it streaming into the next attempt.
  const roundStartedAt = Date.now();
  const roundUsage: RuntimeModelUsage = {};
  let requestDiagnostic: PromptRequestDiagnostic | undefined;
  const acceptRequestDiagnostic = (value: PromptRequestDiagnostic) => {
    const diagnostic = sanitizePromptRequestDiagnostic(value);
    if (diagnostic) {
      requestDiagnostic = diagnostic;
      diagnosticResetReasons.clear();
    }
  };
  const attemptController = new AbortController();
  const attemptSignal = signal
    ? AbortSignal.any([signal, attemptController.signal])
    : attemptController.signal;
  const requestTools = turn.wrappingUp ? [] : getRuntimeOpenAIToolCatalog(deps.toolRunner.catalog);
  // Capture this attempt's actual definitions before stream() can yield or
  // the live catalog can drift. This does not change request/cache fields.
  const prefixDigest = promptPrefixDigest({ systemRules: prompt.system, toolCatalog: requestTools });
  // Recheck on EVERY attempt, including network retries. Cache scope alone
  // cannot see live connector/actor toggles. Failure sends no old payload.
  await deps.toolRunner.validateModelStep?.(attemptSignal);
  let current = await preparePriorTranscript(request, rawRows, authorizeHistory, attemptSignal, true);
  // A new effect's receipt is necessary context. Hiding it and continuing
  // can cause the model to repeat the effect. Historical loss can reset;
  // current-request loss must stop before any further model dispatch.
  if (current.omittedRawIndices.some(i => rawRows[i]?.role === 'tool'
    && rawRows[i].request_id === request.requestId)) {
    throw new Error('E_RUNTIME_CURRENT_RECEIPT_AUTHORIZATION_REQUIRED');
  }
  transcript.projectionReceipt = { rendererVersion: PROMPT_RENDERER_VERSION, throughRawRecord: current.rawCursor, omittedRawIndices: current.omittedRawIndices, invalidatedRawIndices: current.invalidatedRawIndices };
  const losses = current.omittedRawIndices.map(rawIndex => ({ rawIndex, retainedChars: 0 }));
  transcript.activeSources = current.replayRawIndices.filter(i => rawRows[i].tool);
  evidenceRows.splice(0, evidenceRows.length, ...current.records.filter(r => r.tool));
  if (current.authorityChanged || hasNewProjectionLoss(transcript.epochState, losses)) {
    await advanceEpoch('scope_changed', losses, null);
    await controlRecord('history_reset', RUNTIME_CONTROL_TEXT.history_reset);
    // Only a hidden epoch row and this model-visible reset notice were
    // appended. Keep the authorization snapshot that the epoch records;
    // another live check here could disagree with that durable receipt.
    const noticeIndex = rawRows.length - 1;
    const notice = rawRows[noticeIndex];
    current = { ...current, checkpointEpoch: transcript.epochState.epoch, replacement: undefined, cache: null,
      rawCursor: rawRows.length, sourceDigest: rawPromptSourceDigest(rawRows),
      replayRecords: [...current.replayRecords, notice], replayRawIndices: [...current.replayRawIndices, noticeIndex],
      records: [...current.records, notice], rawIndices: [...current.rawIndices, noticeIndex] };
  }
  const frozen = await freezePriorTranscript(current);
  turn.messages = frozen.messages;
  const pressure = buildPressureCheckpoint({ rawRecords: rawRows,
    records: current.replayRecords, rawIndices: current.replayRawIndices, messages: turn.messages,
    scopeHash, requestId: request.requestId, system: prompt.system, tools: requestTools,
    softMaxChars: deps.softPromptContextChars ?? DEFAULT_RUNTIME_KERNEL_CONFIG.softPromptContextChars,
    maxChars: deps.maxPromptContextChars ?? DEFAULT_RUNTIME_KERNEL_CONFIG.maxPromptContextChars,
    historyBudget, previousReplacement: current.replacement });
  if (pressure) {
    const { replacement, losses: pressureLosses } = pressure;
    // A single durable control carries both the loss epoch and replacement.
    // Do not modify first snapshots or switch the sent view before append.
    transcript.projectionReceipt = { rendererVersion: PROMPT_RENDERER_VERSION, throughRawRecord: current.rawCursor,
      omittedRawIndices: current.omittedRawIndices, invalidatedRawIndices: current.invalidatedRawIndices };
    const reason = replacement.messages.some(m => m.content.startsWith('## Runtime history checkpoint')) ? 'pressure_checkpoint' : 'prune';
    await advanceEpoch(reason, pressureLosses, replacement);
    turn.messages = [...replacement.messages];
    await freezePriorTranscript({ ...current, checkpointEpoch: transcript.epochState.epoch, replacement, cache: null });
  }
  turn.message = turn.messages.map(block => block.content).join('\n\n');
  // Prompt persistence awaited after the history gate; fence actual dispatch.
  await deps.toolRunner.validateModelStep?.(attemptSignal);
  const iterator = deps.modelAdapter.stream({
    userId: request.userId,
    requestId: request.requestId,
    runtimeSessionId: request.runtimeSessionId,
    message: turn.message,
    messages: turn.messages,
    systemPrompt: prompt.system,
    modelProfile: request.modelProfile,
    workingDir: request.workingDir,
    readOnlyRoots: request.readOnlyRoots,
    tools: requestTools,
    promptProjection: { checkpointEpoch: transcript.epochState.epoch, scopeDigest: scopeHash,
      rendererVersion: PROMPT_RENDERER_VERSION, sourceDigest: current.sourceDigest,
      controlHeadDigest: diagnosticResetHistory.at(-1)?.controlDigest,
      throughRawRecord: current.rawCursor, resetReasons: [...diagnosticResetReasons], resetHistory: [...diagnosticResetHistory] },
    ...(turn.wrappingUp ? { maxOutputTokens: 1200 } : {}),
  }, { signal: attemptSignal,
    // Submission can race cancellation before nextModelEvent returns. Keep
    // the same sanitized receipt even when its iterator event loses the race.
    onRequestDiagnostic: acceptRequestDiagnostic,
  })[Symbol.asyncIterator]();
  return {
    iterator, attemptController, acceptRequestDiagnostic, roundUsage, roundStartedAt, prefixDigest,
    get requestDiagnostic() { return requestDiagnostic; },
  };
}

async function* consumeModelAttempt(
  request: RuntimeKernelRequest,
  round: number,
  transcript: Awaited<ReturnType<typeof createTranscriptState>>,
  turn: NonNullable<RuntimeStageResult<typeof prepareRuntimeTurn>>,
  step: NonNullable<RuntimeStageResult<typeof startRuntimeRound>>,
  attempt: Awaited<ReturnType<typeof openModelAttempt>>,
) {
  const { signal } = transcript;
  const { transcriptGate, timing, prompt } = turn;
  const {
    toolCalls, forecastCalls, maxModelRetries, streamIdleTimeoutMs, persistAcceptedText,
    modelErrorMetadata, textFilter
  } = step;
  const {
    iterator, attemptController, acceptRequestDiagnostic, roundUsage, roundStartedAt, prefixDigest
  } = attempt;
  let interrupted = false;
  let attemptCompleted = false;
  let retryCategory: RetryCategory = 'network';
  const retryable = (): boolean => !turn.wrappingUp && step.finalText === '' && toolCalls.length === 0 && forecastCalls.length === 0 && step.modelAttempt < maxModelRetries;
  try {
    for (;;) {
      const next = await nextModelEvent(iterator, streamIdleTimeoutMs, signal);
      if (next === MODEL_STREAM_IDLE) {
        if (isRuntimeAborted(signal)) {
          await persistAcceptedText();
        yield { type: 'cancelled' as const, ...eventBase(request), metadata: { code: 'aborted' } };
          void iterator.return?.().catch(() => {});
          return;
        }
        if (!retryable()) {
          await persistAcceptedText();
          yield {
            type: 'error' as const,
            ...eventBase(request),
            error: `model stream produced no event for ${streamIdleTimeoutMs}ms`,
            metadata: modelErrorMetadata('model_stream_idle'),
          };
          void iterator.return?.().catch(() => {});
          return;
        }
        interrupted = true;
        attemptController.abort();
        void iterator.return?.().catch(() => {});
        break;
      }
      if (isRuntimeAborted(signal)) {
        attemptController.abort();
        await persistAcceptedText();
        yield { type: 'cancelled' as const, ...eventBase(request), metadata: { code: 'aborted' } };
        return;
      }
      if (next.done) { attemptCompleted = true; break; }
      const modelEvent = next.value;
      if (modelEvent.type === 'done') { attemptCompleted = true; break; }
      if (isRuntimeAborted(signal)) {
        await persistAcceptedText();
        yield { type: 'cancelled' as const, ...eventBase(request), metadata: { code: 'aborted' } };
        void iterator.return?.().catch(() => {});
        return;
      }
      if (modelEvent.type === 'request_diagnostic') {
        acceptRequestDiagnostic(modelEvent.diagnostic);
      } else if (modelEvent.type === 'delta') {
        step.finalText += modelEvent.text;
        // An unverified "minutes are ready" must not leak through streaming.
        const visible = textFilter.push(modelEvent.text);
        if (!turn.wrappingUp && !transcriptGate.closed() && visible) {
          step.visibleText += visible;
          if (timing && visible.trim()) {
            if (!turn.firstVisibleTextMarked) {
              timing.mark('first_visible_text');
              turn.firstVisibleTextMarked = true;
            }
            if (!turn.firstProgressOutputMarked && !step.commitProgressOutput) {
              step.commitProgressOutput = timing.captureMark('first_progress_output');
            }
            // A streamed preamble can be followed by tools much later.
            // Capture now, classify after the entire round is known. No
            // model/classifier call or display delay is introduced.
            if (!turn.firstUsefulOutputMarked && !step.commitUsefulOutput
              && !isPossibleStatusPlaceholderPrefix(step.visibleText.slice(0, 64))) {
              step.commitUsefulOutput = timing.captureMark('first_useful_output');
              step.commitAnswerOutput = timing.captureMark('first_answer_output');
            }
          }
          yield { type: 'model_delta' as const, ...eventBase(request), text: visible };
        }
      } else if (modelEvent.type === 'tool_call') {
        // Forecasts are metadata, never executable tools or visible tool events.
        if (modelEvent.call.name === KSTAR_FORECAST_TOOL) {
          forecastCalls.push(modelEvent.call);
        } else {
          toolCalls.push(modelEvent.call);
          const toolCallEvent: RuntimeKernelEvent = {
            type: 'tool_call',
            ...eventBase(request),
            metadata: { id: modelEvent.call.id, name: modelEvent.call.name, arguments: modelEvent.call.arguments },
          };
          if (!turn.wrappingUp) yield toolCallEvent;
        }
      } else if (modelEvent.type === 'usage') {
        const usage = modelEvent.usage;
        if (usage.inputTokens !== undefined) roundUsage.inputTokens = usage.inputTokens;
        if (usage.outputTokens !== undefined) roundUsage.outputTokens = usage.outputTokens;
        if (usage.totalTokens !== undefined) roundUsage.totalTokens = usage.totalTokens;
        if (usage.cacheReadTokens !== undefined) roundUsage.cacheReadTokens = usage.cacheReadTokens;
        if (usage.cacheWriteTokens !== undefined) roundUsage.cacheWriteTokens = usage.cacheWriteTokens;
      } else if (modelEvent.type === 'error') {
        if (modelEvent.code === 'cancelled' || isRuntimeAborted(signal)) {
          await persistAcceptedText();
        yield { type: 'cancelled' as const, ...eventBase(request), metadata: { code: 'aborted' } };
          return;
        }
        retryCategory = modelEvent.code === 'provider_auth' ? 'auth'
          : modelEvent.code === 'provider_rate_limit' ? 'rate_limit'
          : modelEvent.code === 'provider_server_error' ? 'server'
          : modelEvent.code === 'provider_network' ? 'network'
          : modelEvent.code === 'cancelled' ? 'cancelled'
          : 'other';
        if (retryable()) {
          interrupted = true;
          attemptController.abort();
          void iterator.return?.().catch(() => {});
          break;
        }
        await persistAcceptedText();
        yield { type: 'error' as const, ...eventBase(request), error: modelEvent.message, metadata: modelErrorMetadata(modelEvent.code) };
        void iterator.return?.().catch(() => {});
        return;
      }
    }
  } catch (error) {
    if (step.recordFailure) throw step.recordFailure;
    if (isRuntimeAborted(signal)) {
      await persistAcceptedText();
      yield { type: 'cancelled' as const, ...eventBase(request), metadata: { code: 'aborted' } };
      return;
    }
    if (!retryable()) {
      await persistAcceptedText();
      yield {
        type: 'error' as const,
        ...eventBase(request),
        error: error instanceof Error ? error.message : String(error),
        metadata: modelErrorMetadata('model_stream_error'),
      };
      return;
    }
    interrupted = true;
    attemptController.abort();
  } finally {
    if (!attemptCompleted) attemptController.abort();
    void iterator.return?.().catch(() => {});
    timing?.recordModelRound({
      durationMs: Date.now() - roundStartedAt,
      retry: step.modelAttempt > 0,
      usage: roundUsage,
    });
    await appendRuntimeRoundMetric(request.userId, {
      kind: 'round',
      usage_schema_version: 2,
      request_id: request.requestId,
      runtime_session_id: request.runtimeSessionId,
      ...(request.traceId ? { trace_id: request.traceId } : {}),
      round,
      prompt_chars: prompt.system.length + turn.message.length,
      tool_calls: toolCalls.length,
      model_ms: Date.now() - roundStartedAt,
      prompt_prefix_digest: prefixDigest,
      prompt_prefix_digest_version: PROMPT_PREFIX_DIGEST_VERSION,
      ...(attempt.requestDiagnostic ? { request_diagnostic: attempt.requestDiagnostic } : {}),
      model_attempts: 1,
      attempt: step.modelAttempt,
      phase: turn.wrappingUp ? 'wrapup' : 'execution',
      ...(roundUsage.inputTokens !== undefined ? { input_tokens: roundUsage.inputTokens } : {}),
      ...(roundUsage.outputTokens !== undefined ? { output_tokens: roundUsage.outputTokens } : {}),
      ...(roundUsage.totalTokens !== undefined ? { total_tokens: roundUsage.totalTokens } : {}),
      ...(roundUsage.cacheReadTokens !== undefined ? { cache_read_tokens: roundUsage.cacheReadTokens } : {}),
      ...(roundUsage.cacheWriteTokens !== undefined ? { cache_write_tokens: roundUsage.cacheWriteTokens } : {}),
      ...(request.agentId ? { agent_id: request.agentId } : {}),
      created_at: new Date().toISOString(),
    });
  }
  return { interrupted, retryCategory };
}

async function* retryModelAttempt(
  request: RuntimeKernelRequest,
  step: NonNullable<RuntimeStageResult<typeof startRuntimeRound>>,
  outcome: NonNullable<RuntimeStageResult<typeof consumeModelAttempt>>,
) {
  const { maxModelRetries, modelErrorMetadata, toolCalls } = step;
  const { interrupted, retryCategory } = outcome;
  if (!interrupted) {
    step.streamFinished = true;
    return 'done' as const;
  }
  step.modelAttempt += 1;
  if (step.modelAttempt > maxModelRetries) {
    yield {
      type: 'error' as const,
      ...eventBase(request),
      error: `model stream did not recover after ${maxModelRetries} retries`,
      metadata: modelErrorMetadata('model_stream_idle'),
    };
    return;
  }
  // Shared retry policy: classification, bounded backoff and provider
  // Retry-After live in util/execution-policy, not in this loop.
  const category: RetryCategory = retryCategory;
  const decision = decideRetry({
    category,
    attempt: step.modelAttempt - 1,
    visibleOutput: step.finalText.trim().length > 0,
    effectStarted: toolCalls.length > 0,
  });
  if (decision.action === 'stop') {
    yield { type: 'error' as const, ...eventBase(request), error: decision.code, metadata: { code: decision.code } };
    return;
  }
  await pause(decision.delayMs);
  return 'retry' as const;
}

async function* decideRoundOutcome(
  request: RuntimeKernelRequest,
  deps: RuntimeExecutionLoopDeps,
  round: number,
  transcript: Awaited<ReturnType<typeof createTranscriptState>>,
  turn: NonNullable<RuntimeStageResult<typeof prepareRuntimeTurn>>,
  confirmation: NonNullable<RuntimeStageResult<typeof resumeConfirmation>>,
  step: NonNullable<RuntimeStageResult<typeof startRuntimeRound>>,
) {
  const { signal, record, evidenceRows, controlRecord, takeSteers, consumeSteers } = transcript;
  const { transcriptGate, toolCallBudget, maxTerminalReplans, timing } = turn;
  const { awaitingConfirmation } = confirmation;
  const { persistAcceptedText, toolCalls, forecastCalls } = step;
  step.finalText = stripHiddenMetadata(step.finalText);
  if (isRuntimeAborted(signal)) {
    await persistAcceptedText();
    yield { type: 'cancelled' as const, ...eventBase(request), metadata: { code: 'aborted' } };
    return;
  }
  if (turn.wrappingUp) {
    const reply = !toolCalls.length && !forecastCalls.length ? step.finalText.trim() : '';
    if (reply) await record('assistant', reply);
    if (isRuntimeAborted(signal)) {
      yield { type: 'cancelled' as const, ...eventBase(request), metadata: { code: 'aborted' } };
      return;
    }
    yield { type: 'error' as const, ...eventBase(request),
      error: 'Tool-call budget exhausted; task completion has not been established.',
      metadata: { code: 'tool_call_limit', incomplete: true,
        ...(reply ? { reply } : {}),
        ...(toolCalls.length || forecastCalls.length ? { reason: 'wrapup_tool_call_disallowed' } : {}) } };
    return;
  }
  if (!toolCalls.length) {
    const recovered = parseTextToolCalls(step.finalText, new Set(deps.toolRunner.catalog.map((entry) => entry.name)), `text-call-${round}`);
    if (recovered) {
      for (const call of recovered) {
        if (call.name === KSTAR_FORECAST_TOOL) { forecastCalls.push(call); continue; }
        toolCalls.push(call);
        yield { type: 'tool_call' as const, ...eventBase(request), metadata: { id: call.id, name: call.name, arguments: call.arguments } };
      }
      step.finalText = '';
    }
  }
  if ((toolCalls.length || forecastCalls.length) && step.finalText.trim()) await record('assistant', step.finalText);
  if (toolCalls.length || forecastCalls.length) {
    const evidence: RuntimeResultEvidence[] = [];
    const restoredReads: NonNullable<RuntimeToolResult['retrieval']>[] = [];
    for (const row of evidenceRows) {
      const result = row.tool?.result;
      if (!result) continue;
      const receipt = result.persistedOutput;
      if (receipt) evidence.push({ ref: receipt.ref, ...(receipt.sourceVersion ? { sourceVersion: receipt.sourceVersion } : {}),
        sourceStatus: receipt.sourceStatus ?? 'unknown', sourceIsError: result.isError === true,
        sourceUnconfirmed: isToolExecutionUnconfirmed(result.execution) });
      if (result.retrieval) {
        evidence.push(result.retrieval);
        restoredReads.push(result.retrieval);
      }
    }
    deps.toolRunner.beginModelStep?.({ epoch: transcript.epochState.epoch, evidence, restoredReads });
  }
  let forecastHandled = false;
  for (const call of forecastCalls) {
    forecastHandled = true;
    const parsed = parseKstarForecastEnvelope(call.arguments);
    let result: RuntimeToolResult;
    if (parsed.ok) {
      try {
        await deps.forecastSink?.({ request, envelope: parsed.envelope, frozenAt: new Date().toISOString() });
        result = { content: `Forecast recorded for ${parsed.envelope.actions.length} action(s). Continue with the planned work.` };
      } catch {
        // 预测是学习信号，不是执行门：落盘失败只回灌一句，不阻断任务。
        result = { content: 'Forecast was not recorded; continue with the planned work.' };
      }
    } else {
      result = { content: `[E_KSTAR_FORECAST_INVALID] ${'reason' in parsed ? parsed.reason : 'invalid forecast'}. Fix the envelope and call the tool again, or continue without a forecast.`, isError: true };
    }
    const rendered = renderToolResult(call, result);
    await record('tool', rendered, { call_id: call.id, name: call.name, input: call.arguments, result });
    yield {
      type: 'kstar_forecast' as const,
      ...eventBase(request),
      metadata: { id: call.id, actionCount: parsed.ok ? parsed.envelope.actions.length : 0, ok: parsed.ok },
    };
  }
  if (!toolCalls.length && forecastHandled) {
    // Prose in a forecast round is progress. A forecast never closes work,
    // including on the last permitted round.
    if (step.commitProgressOutput && !turn.firstProgressOutputMarked) {
      step.commitProgressOutput();
      turn.firstProgressOutputMarked = true;
    }
    if (isRuntimeAborted(signal)) {
      yield { type: 'cancelled' as const, ...eventBase(request), metadata: { code: 'aborted' } };
      return;
    }
    if (round >= deps.maxToolRounds) {
      const error = 'runtime exceeded max tool rounds';
      await record('system', error);
      yield { type: 'error' as const, ...eventBase(request), error,
        metadata: { code: 'max_tool_rounds', maxToolRounds: deps.maxToolRounds } };
      return;
    }

    return 'retry' as const;
  }
  if (!toolCalls.length && !step.finalText.trim()) {
    if (!turn.wrappingUp && !turn.emptyRetried && round < deps.maxToolRounds) {
      turn.emptyRetried = true;
      await controlRecord('empty_response_retry', RUNTIME_CONTROL_TEXT.empty_response_retry);
      return 'retry' as const;
    }
    yield { type: 'error' as const, ...eventBase(request), error: 'The model returned an empty response twice.', metadata: { code: 'empty_model_response' } };
    return;
  }
  if (toolCalls.length && step.commitProgressOutput && !turn.firstProgressOutputMarked) {
    step.commitProgressOutput();
    turn.firstProgressOutputMarked = true;
  }
  if (!toolCalls.length) {
    if (transcriptGate.closed() && awaitingConfirmation) {
      if (step.finalText.trim()) await record('assistant', step.finalText);
      yield { type: 'error' as const, ...eventBase(request), error: awaitingConfirmation,
        metadata: { code: 'transcript_confirmation_required',
          ...(step.finalText.trim() ? { reply: step.finalText.trim().slice(0, 4000) } : {}) } };
      return;
    }
    if (transcriptGate.closed()) {
      yield { type: 'error' as const, ...eventBase(request), error: 'Transcript correction is incomplete. Resolve correction errors or pending confirmation before generating minutes.', metadata: { code: 'transcript_correction_incomplete' } };
      return;
    }
    const terminalSteers = takeSteers();
    if (terminalSteers.length) {
      if (step.finalText.trim()) await record('assistant', step.finalText);
      yield* consumeSteers(terminalSteers);
      return 'retry' as const;
    }
    await record('assistant', step.finalText);
    if (!request.serviceExecution && deps.checkTerminal && !turn.wrappingUp && !isRuntimeAborted(signal)) {
      const remainingRounds = Math.max(0, deps.maxToolRounds - round);
      const remainingToolCalls = toolCallBudget !== undefined
        ? Math.max(0, toolCallBudget - turn.executedToolCalls)
        : undefined;
      let terminalCheck: RuntimeTerminalCheckResult | null = null;
      try {
        terminalCheck = await deps.checkTerminal({
          request,
          round,
          replanCount: turn.replanCount,
          maxReplans: maxTerminalReplans,
          executedToolCalls: turn.executedToolCalls,
          remainingRounds,
          ...(remainingToolCalls !== undefined ? { remainingToolCalls } : {}),
          finalText: step.finalText,
        });
      } catch {
        // Host final gate remains authoritative fail-closed safety net.
        terminalCheck = null;
      }
      if (terminalCheck && !terminalCheck.accepted) {
        const hasBudget = remainingRounds > 0 && (remainingToolCalls === undefined || remainingToolCalls > 0);
        if (terminalCheck.retryable && turn.replanCount < maxTerminalReplans && hasBudget) {
          turn.replanCount += 1;
          // Bounded replanning NEVER resets round, executedToolCalls, or toolCallBudget.
          const feedback = (terminalCheck.feedback || '').trim()
            || 'Host acceptance criteria were not met yet. Inspect missing evidence and complete the remaining work within the current budget.';
          await controlRecord(
            'terminal_replan',
            `[Host Acceptance Check · Replan ${turn.replanCount}/${maxTerminalReplans}] ${feedback}`,
          );
          return 'retry' as const;
        }
        if (terminalCheck.terminalError) {
          yield {
            type: 'error' as const,
            ...eventBase(request),
            error: terminalCheck.terminalError.error,
            metadata: {
              code: terminalCheck.terminalError.code,
              replanCount: turn.replanCount,
              maxTerminalReplans,
            },
          };
          return;
        }
      }
    }
    // Only a non-placeholder terminal reply qualifies as answer text.
    // This metric is structural, not a factual correctness claim: business
    // acceptance remains the host gate's job. Tool-round prose is progress.
    if (timing && !turn.firstUsefulOutputMarked && !isStatusPlaceholderText(step.finalText)) {
      if (!turn.firstVisibleTextMarked) timing.mark('first_visible_text');
      (step.commitUsefulOutput ?? timing.captureMark('first_useful_output'))();
      (step.commitAnswerOutput ?? timing.captureMark('first_answer_output'))();
      turn.firstUsefulOutputMarked = true;
    } else if (step.commitProgressOutput && !turn.firstProgressOutputMarked) {
      step.commitProgressOutput();
      turn.firstProgressOutputMarked = true;
    }
    if (isRuntimeAborted(signal)) {
      yield { type: 'cancelled' as const, ...eventBase(request), metadata: { code: 'aborted' } };
      return;
    }
    timing?.mark('completed');
    // 判断 8 / R10：收尾钩子只持久化处理引用（observation refs），模型加工走
    // 已有后台管线；失败不改变已返回的结果，也不阻挡 result 事件。
    if (!request.serviceExecution) {
      void Promise.resolve().then(() => deps.memoryExtractor?.({ request, finalText: step.finalText })).catch(() => undefined);
      void Promise.resolve().then(() => deps.afterTurn?.({ request, finalText: step.finalText, status: 'completed' })).catch(() => undefined);
    }
    yield { type: 'result' as const, ...eventBase(request), text: step.finalText };
    return;
  }

  if (round >= deps.maxToolRounds) {
    const error = 'runtime exceeded max tool rounds';
    await record('system', error);
    yield { type: 'error' as const, ...eventBase(request), error, metadata: { code: 'max_tool_rounds', maxToolRounds: deps.maxToolRounds } };
    return;
  }
  return 'tools' as const;
}

async function* executeRoundTools(
  request: RuntimeKernelRequest,
  deps: RuntimeExecutionLoopDeps,
  round: number,
  transcript: Awaited<ReturnType<typeof createTranscriptState>>,
  turn: NonNullable<RuntimeStageResult<typeof prepareRuntimeTurn>>,
  tools: Awaited<ReturnType<typeof createToolPipeline>>,
  confirmation: NonNullable<RuntimeStageResult<typeof resumeConfirmation>>,
  step: NonNullable<RuntimeStageResult<typeof startRuntimeRound>>,
) {
  const { signal, record, controlRecord } = transcript;
  const { noteToolResult, transcriptGate, toolCallBudget, maxParallel } = turn;
  const { runWithIntentBarrier, runShellWithOutput } = tools;
  const { awaitingConfirmation } = confirmation;
  const { toolCalls } = step;
  // Emit the terminal cancellation event and stop this round when an abort was
  // accepted during the barrier.
  const flushBarrierCancellation = async (): Promise<RuntimeKernelEvent[]> => {
    if (!tools.cancelledDuringBarrier && !isRuntimeAborted(signal)) return [];
    tools.cancelledDuringBarrier = false;
    return [{ type: 'cancelled', ...eventBase(request), metadata: { code: 'aborted' } }];
  };
  const roundToolStatus = new Map<string, string>();
  const finalizeToolCall = async (
    call: RuntimeModelToolCall,
    result: RuntimeToolResult,
  ): Promise<{ events: RuntimeKernelEvent[]; stop: boolean }> => {
    roundToolStatus.set(call.id, result.isError ? 'error' : 'ok');
    noteToolResult(call, result);
    transcriptGate.after(call.name, call.arguments, result);
    if (deps.afterTool) {
      try {
        await deps.afterTool({ request, call, result, round });
      } catch {
        // Post-tool observation hooks must never break execution.
      }
    }
    const rendered = renderToolResult(call, result);
    await record('tool', rendered, { call_id: call.id, name: call.name, input: call.arguments, result });
    const events: RuntimeKernelEvent[] = [
      { type: 'tool_result', ...eventBase(request), text: result.content, metadata: { id: call.id, name: call.name, isError: !!result.isError, ...(result.execution ? { execution: result.execution } : {}) } },
    ];
    if (isToolExecutionUnconfirmed(result.execution)) {
      events.push({ type: 'error', ...eventBase(request),
        error: 'The action outcome is unconfirmed. Check external state before repeating it; do not replay automatically.',
        metadata: { code: 'tool_execution_unconfirmed', incomplete: true, tool: call.name } });
      return { events, stop: true };
    }
    if (result.isError && /^\[(?:E_RUNTIME_ISOLATION_UNAVAILABLE|E_EXECUTION_CLEANUP_PENDING|E_RUNTIME_CLEANUP_PENDING)\]/.test(result.content)) {
      events.push({ type: 'error', ...eventBase(request), error: result.content, metadata: { code: 'execution_cleanup_pending' } });
      return { events, stop: true };
    }
    if (call.name.startsWith('browser_') && result.isError && result.content.startsWith('[E_BROWSER_WAF_USER_ACTION_REQUIRED]')) {
      events.push({ type: 'error', ...eventBase(request), error: 'Manual browser verification required.',
        metadata: { code: 'browser_verification_required' } });
      return { events, stop: true };
    }
    if (call.name.startsWith('transcript_glossary_') && result.isError
      && result.content.startsWith('[E_RUNTIME_HOST_TOOL_SCOPE]')) {
      // A broken host binding cannot be repaired by changing transcript
      // arguments. Stop here instead of spending turns retrying private data.
      events.push({ type: 'error', ...eventBase(request), error: result.content,
        metadata: { code: 'transcript_scope_mismatch' } });
      return { events, stop: true };
    }
    if (result.correction?.state === 'blocked' || result.correction?.state === 'needs_confirmation') {
      events.push({
        type: 'error', ...eventBase(request),
        error: result.correction.confirmationItems?.length
          ? result.correction.confirmationItems.map(item => `- 「${item.wrong}」 → 「${item.correct}」 (${item.count})\n  ${item.context}`).join('\n')
          : 'Transcript correction requires resolution before minutes can be generated.',
        metadata: { code: result.correction.state === 'needs_confirmation' ? 'transcript_confirmation_required' : 'transcript_correction_incomplete' },
      });
      return { events, stop: true };
    }
    // 工具报错是可恢复输入，不是整轮致命错误：错误文本已经随 tool_result 回灌给
    // 模型（后续轮次的 canonical messages），让它自己换工具/改参数/如实说明。此前这里
    // 直接 yield error 并 return，导致任何一次工具失败都把整轮判死——真机上
    // cogseed_workflow（无 workflow 时必然报错）、路径写错、策略拒绝都因此变成
    // 「智能体未能完成本次回复，请重试」，而重试只会再撞同一面墙。
    // 终止仍由模型自身失败与 maxToolRounds 兜底（见上方与下方分支）。
    return { events, stop: false };
  };

  let cursor = 0;
  let budgetNote = '';
  const budgetSkipped = (call: RuntimeModelToolCall): RuntimeToolResult => ({
    content: `[E_TOOL_CALL_BUDGET] ${call.name} was not executed: the run's tool-call budget (${toolCallBudget}) is exhausted.`,
    isError: true,
  });
  // Only the human can settle the open card; a rescan would just reissue it.
  const preflightFor = (call: RuntimeModelToolCall): RuntimeToolResult | undefined => (
    (awaitingConfirmation && (call.name === 'transcript_glossary_scan' || call.name === 'transcript_glossary_apply')
      ? { content: '[E_TRANSCRIPT_CONFIRMATION_PENDING] The user has not decided the open items yet. Do not scan or apply now; end your turn and ask about the undecided items.', isError: true }
      : undefined)
    ?? transcriptGate.before(call.name, call.arguments)
  );
  while (cursor < toolCalls.length) {
    const call = toolCalls[cursor];
    const pre = preflightFor(call);
    if (!pre && isParallelSafeRuntimeTool(call.name)) {
      const group: RuntimeModelToolCall[] = [call];
      let next = cursor + 1;
      while (next < toolCalls.length && isParallelSafeRuntimeTool(toolCalls[next].name)) {
        group.push(toolCalls[next]);
        next += 1;
      }
      // Pre-gated proposals are excluded before allocation. Only proposals
      // that passed the local checks can be admitted; the rest get a
      // same-ID skipped receipt in place.
      const pres = group.map(item => preflightFor(item));
      const executableIndexes = group.map((_item, index) => index).filter(index => !pres[index]);
      const admission = admitToolBatch(toolCallBudget, turn.executedToolCalls, executableIndexes.length);
      const admitted = new Set(executableIndexes.slice(0, admission.admitted));
      if (admission.skipped > 0) {
        budgetNote = 'The tool-call budget is exhausted. Do not request more tools; summarise what is complete and what remains, or ask the user.';
      }
      const admittedIndexes = group.map((_item, index) => index).filter(index => admitted.has(index));
      const results = await runBounded(admittedIndexes, maxParallel, async (index) =>
        pres[index] ?? await runWithIntentBarrier(group[index], round));
      const byIndex = new Map<number, RuntimeToolResult>();
      admittedIndexes.forEach((groupIndex, position) => byIndex.set(groupIndex, results[position]));
      let groupTerminal: RuntimeKernelEvent | undefined;
      for (let index = 0; index < group.length; index += 1) {
        const item = group[index];
        const result = pres[index]
          ?? byIndex.get(index)
          ?? (admitted.has(index) ? { content: '[E_RUNTIME_TOOL_ERROR] tool result missing', isError: true } : budgetSkipped(item));
        const outcome = await finalizeToolCall(item, result);
        for (const event of outcome.events) {
          if (event.type === 'error') groupTerminal ??= event;
          else yield event;
        }
      }
      for (const event of await flushBarrierCancellation()) { yield event; return; }
      if (groupTerminal) { yield groupTerminal; return; }
      if (turn.failureTrip) {
        yield { type: 'error' as const, ...eventBase(request),
          error: `tool failure guard stopped the turn after repeated ${turn.failureTrip.code} failures`,
          metadata: { code: 'tool_failure_guard' } };
        return;
      }
      cursor = next;
      continue;
    }
    if (!pre && toolCallBudget !== undefined && turn.executedToolCalls >= toolCallBudget) {
      budgetNote = 'The tool-call budget is exhausted. Do not request more tools; summarise what is complete and what remains, or ask the user.';
      const outcome = await finalizeToolCall(call, budgetSkipped(call));
      for (const event of outcome.events) yield event;
      if (outcome.stop) return;
      cursor += 1;
      continue;
    }
    const result = pre ?? (call.name === 'bash' && !request.serviceExecution
      ? yield* runShellWithOutput(call, round) : await runWithIntentBarrier(call, round));
    const outcome = await finalizeToolCall(call, result);
    for (const event of outcome.events) if (event.type !== 'error' || !isRuntimeAborted(signal)) yield event;
    for (const event of await flushBarrierCancellation()) { yield event; return; }
    if (outcome.stop) return;
    if (turn.failureTrip) {
      yield {
        type: 'error' as const, ...eventBase(request),
        error: `tool failure guard stopped the turn after repeated ${turn.failureTrip.code} failures`,
        metadata: { code: 'tool_failure_guard' },
      };
      return;
    }
    for (const event of await flushBarrierCancellation()) { yield event; return; }
    cursor += 1;
  }

  if (budgetNote || (toolCallBudget !== undefined && turn.executedToolCalls >= toolCallBudget)) {
    turn.wrappingUp = true;
    await controlRecord('budget', RUNTIME_CONTROL_TEXT.budget);
  }
  return true;
}
