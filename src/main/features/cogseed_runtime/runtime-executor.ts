import type { RuntimeHistorySourceCoordinate } from './kernel/prompt-transcript';
import { PC_ROOT } from '../../paths';
import { createCogSeedRuntimeProvider } from '../cogseed_backend/model-provider';
import { cogseedConnectorManager } from '../cogseed_backend/connector-manager';
import { cogseedKbManager } from '../cogseed_backend/cogseed-kb-store';
import { appendActionSnapshots, appendRuntimeObservationRef, listActionSnapshots } from '../kstar/action-snapshot';
import { DEFAULT_RUNTIME_KERNEL_CONFIG, COGSEED_RUNTIME_TOOL_POLICY } from './kernel/config';
import { appendRuntimeExecutionMetric } from './kernel/metrics-store';
import { createExecutionTiming } from '../../util/execution-timing';
import { appendRuntimeIntent } from './kernel/intent-journal';
import { createCogSeedAgentKernel, type CogSeedAgentKernel, type CogSeedAgentKernelDeps } from './kernel';
import type { RuntimeKernelEvent, RuntimeKernelRequest } from './kernel/types';
import {
  createRuntimeModelAdapter,
  type RuntimeModelAdapter,
  type RuntimeModelProvider,
} from './kernel/model-adapter';
import { createRuntimeToolRunner, type RuntimeToolRunner } from './kernel/tools/runner';
import type { RuntimeHostToolClient } from './kernel/tools/host-tools';
import type { RuntimeEventEnvelope, RuntimeRunRequest, RuntimeSteerMessage } from './protocol';

export type RuntimeExecutor = ((request: RuntimeRunRequest, opts?: { signal?: AbortSignal | null; drainSteer?: () => RuntimeSteerMessage[] }) => AsyncIterable<RuntimeEventEnvelope>) & {
  disposeSession?(userId: string, runtimeSessionId: string): void;
  dispose?(): void;
};
export const LIGHT_RUNTIME_MAX_TOOL_ROUNDS = 24;

export interface NativeRuntimeExecutorDeps {
  modelAdapter?: RuntimeModelAdapter;
  provider?: RuntimeModelProvider;
  toolRunnerFactory?: (request: RuntimeKernelRequest) => RuntimeToolRunner;
  kernelFactory?: (deps: CogSeedAgentKernelDeps) => CogSeedAgentKernel;
  maxToolRounds?: number;
  hostToolClient?: RuntimeHostToolClient;
}

export function runtimeKernelRequestFromProtocol(request: RuntimeRunRequest): RuntimeKernelRequest {
  const allowedSkillIds = request.allowed_skill_ids ?? [];
  return {
    userId: request.user_id,
    requestId: request.request_id,
    runtimeSessionId: request.runtime_session_id,
    ...(request.trace_id ? { traceId: request.trace_id } : {}),
    task: request.task,
    ...(request.service_execution ? { serviceExecution: true as const } : {}),
    context: request.context,
    attachments: request.attachments,
    readOnlyRoots: request.read_only_roots ?? [],
    writableRoots: request.writable_roots ?? [],
    // 策略由主进程随请求下发（会话权限模式 + 工作区推导）；缺省仍是 deny-all。
    // skillRun 维持既有语义：仅当该 Agent 带 skill 白名单时升级。
    toolPolicy: (() => {
      const base = request.tool_policy ?? COGSEED_RUNTIME_TOOL_POLICY;
      return allowedSkillIds.length ? { ...base, skillRun: 'allowlisted_skills' } : base;
    })(),
    capabilities: request.capabilities ?? [],
    executionKind: 'cogseed-native',
    allowedSkillIds,
    skillVersionPins: request.skill_version_pins ?? [],
    ...(request.max_tool_calls !== undefined ? { maxToolCalls: request.max_tool_calls } : {}),
    ...(request.agent_id ? { agentId: request.agent_id } : {}),
    ...(request.model_profile ? { modelProfile: request.model_profile } : {}),
    ...(request.workspace_root || request.working_dir
      ? { workingDir: request.workspace_root || request.working_dir, workspaceRoot: request.workspace_root || request.working_dir }
      : {}),
  };
}

export function maxToolRoundsForRuntimeRequest(request: RuntimeRunRequest): number {
  if (request.execution_kind && request.execution_kind !== 'cogseed-native') return DEFAULT_RUNTIME_KERNEL_CONFIG.maxToolRounds;
  if (request.agent_id) return DEFAULT_RUNTIME_KERNEL_CONFIG.maxToolRounds;
  if ((request.allowed_skill_ids ?? []).length > 0) return DEFAULT_RUNTIME_KERNEL_CONFIG.maxToolRounds;
  if ((request.writable_roots ?? []).length > 0) return DEFAULT_RUNTIME_KERNEL_CONFIG.maxToolRounds;
  if (request.tool_policy?.fileWrite && request.tool_policy.fileWrite !== 'none') return DEFAULT_RUNTIME_KERNEL_CONFIG.maxToolRounds;
  return LIGHT_RUNTIME_MAX_TOOL_ROUNDS;
}

export function kernelEventToRuntimeEnvelope(event: RuntimeKernelEvent): RuntimeEventEnvelope {
  const base = {
    request_id: event.requestId,
    runtime_session_id: event.runtimeSessionId,
  };
  if (event.type === 'started') {
    return { type: 'event', ...base, status: 'started', ...(event.text ? { text: event.text } : {}) };
  }
  if (event.type === 'model_delta') {
    return { type: 'event', ...base, status: 'running', ...(event.text ? { text: event.text } : {}) };
  }
  if (event.type === 'tool_output') {
    return { type: 'event', ...base, status: 'running', event: { stream: 'tool-output', data: { ...event.metadata, text: event.text } } };
  }
  if (event.type === 'tool_call' || event.type === 'tool_result') {
    const isCall = event.type === 'tool_call';
    const meta = event.metadata ?? {};
    // Two projections of the same tool event, deliberately side by side:
    //   - `metadata.kernel_event` is the kernel-side protocol. Task-event persistence
    //     (cogseed_backend/runtime-controller.ts) and KSTAR episode building
    //     (kstar/episode-builder.ts) read it, and it also carries non-tool kinds such as
    //     `artifact` and `cli_status`. Do not reshape it.
    //   - `event` is the conversation-facing StreamEvent shape that
    //     `group_chat/bus.ts` persists into the process trail and the renderer formats
    //     (`_formatEventLine`), matching what the core-agent path already emits via
    //     `model/core-agent/event-mapper.ts`. Without it the trail mapper sees no
    //     `stream` and drops every tool event, so a kernel run shows no activity at all
    //     while it works. Same tool-event vocabulary, whichever runtime produced it.
    const streamData: Record<string, unknown> = {
      phase: isCall ? 'start' : 'end',
      ...(typeof meta.id === 'string' ? { id: meta.id } : {}),
      ...(typeof meta.name === 'string' ? { name: meta.name } : {}),
      ...(isCall
        ? (meta.arguments != null ? { arguments: meta.arguments } : {})
        : { isError: meta.isError === true }),
    };
    // Tool output can be tens of KB and the trail is capped at 300 items per turn, so the
    // result travels as a bounded one-line preview — the same rule
    // `model/core-agent/event-mapper.ts` applies on the core-agent path. The full text still
    // reaches the model through the tool-result channel; only the rail is trimmed.
    if (!isCall && event.text) {
      const oneLine = event.text.replace(/\s+/g, ' ').trim();
      if (oneLine) streamData.result_preview = oneLine.length > 300 ? `${oneLine.slice(0, 300)}…` : oneLine;
    }
    return {
      type: 'event',
      ...base,
      status: 'running',
      ...(event.text ? { text: event.text } : {}),
      metadata: { kernel_event: event.type, ...meta },
      event: { stream: 'tool', data: streamData },
    };
  }
  if (event.type === 'forecast' || event.type === 'kstar_forecast') {
    // Machine metadata only: no `text`, and the IPC projection drops unknown
    // kernel events, so a prediction can never surface as a user-visible event.
    const meta = event.metadata ?? {};
    return {
      type: 'event',
      ...base,
      status: 'running',
      metadata: { ...meta, kernel_event: event.type },
    };
  }
  if (event.type === 'steer_consumed') {
    return {
      type: 'event', ...base, status: 'running',
      metadata: { ...(event.metadata ?? {}), kernel_event: 'steer_consumed' },
    };
  }
  if (event.type === 'result') {
    return { type: 'result', ...base, status: 'completed', text: event.text ?? '' };
  }
  if (event.type === 'cancelled') {
    return { type: 'error', ...base, status: 'cancelled', error: event.error || 'cancelled', ...(event.metadata ? { metadata: event.metadata } : {}) };
  }
  return { type: 'error', ...base, status: 'failed', error: event.error || 'runtime native kernel error', ...(event.metadata ? { metadata: event.metadata } : {}) };
}

export function createNativeRuntimeExecutor(deps: NativeRuntimeExecutorDeps = {}): RuntimeExecutor {
  const kernelFactory = deps.kernelFactory ?? createCogSeedAgentKernel;
  // Own once, including the bare-provider fallback; never recreate per task.
  const modelAdapter = deps.modelAdapter ?? (deps.provider ? createRuntimeModelAdapter({ provider: deps.provider }) : undefined);
  return Object.assign(async function* runNativeRuntimeRequest(request: RuntimeRunRequest, opts: { signal?: AbortSignal | null } = {}) {
    const kernelRequest = runtimeKernelRequestFromProtocol(request);
    const toolRunner = deps.toolRunnerFactory?.(kernelRequest);
    const rawRoute = (request as { execution_route?: unknown }).execution_route;
    if (rawRoute !== undefined && rawRoute !== 'joint-v1') {
      throw new Error(`Invalid runtime execution_route: ${String(rawRoute)}`);
    }
    const executionRoute = 'joint-v1' as const;
    // One recorder per run, on this process's monotonic clock. The main process
    // correlates by ids; it never subtracts this process's clock.
    const timing = createExecutionTiming({
      requestId: kernelRequest.requestId,
      ...(kernelRequest.traceId ? { traceId: kernelRequest.traceId } : {}),
    });
    const kernel = kernelFactory({
      ...(modelAdapter ? { modelAdapter } : {}),
      ...(toolRunner ? { toolRunner } : {}),
      maxToolRounds: deps.maxToolRounds ?? maxToolRoundsForRuntimeRequest(request),
      forecastSink: async ({ request: kernelRequest, envelope, frozenAt }) => {
        await appendActionSnapshots(kernelRequest.userId, kernelRequest, envelope, { frozenAt });
      },
      memoryExtractor: async ({ request: kernelRequest, finalText }) => {
        const snapshots = await listActionSnapshots(kernelRequest.userId, kernelRequest.runtimeSessionId);
        await appendRuntimeObservationRef(kernelRequest.userId, {
          runtimeSessionId: kernelRequest.runtimeSessionId,
          requestId: kernelRequest.requestId,
          ...(kernelRequest.traceId ? { traceId: kernelRequest.traceId } : {}),
          forecastIds: snapshots.map((snapshot) => snapshot.id),
          finalTextChars: finalText.length,
          observationRefs: [`runtime:${kernelRequest.runtimeSessionId}:${kernelRequest.requestId}`],
        });
      },
      ...(kernelRequest.maxToolCalls !== undefined ? { maxToolCalls: kernelRequest.maxToolCalls } : {}),
      timing,
      // The PR's kstar_forecast control tool is the sole native prediction
      // producer. Historical textual-envelope injection remains a kernel seam.
      requireIntentBarrier: true,
      ...(deps.hostToolClient
        ? {
          checkTerminal: async (ctx) => {
            try {
              const res = await deps.hostToolClient!.call({
                requestId: ctx.request.requestId,
                runtimeSessionId: ctx.request.runtimeSessionId,
                name: 'kstar_check_terminal',
                input: {
                  executed_tool_calls: ctx.executedToolCalls,
                  replan_count: ctx.replanCount,
                },
                signal: opts.signal,
              });
              if (res.isError) return null;
              const parsed = JSON.parse(res.content) as {
                accepted?: boolean;
                retryable?: boolean;
                code?: string;
                feedback?: string;
              };
              if (typeof parsed.accepted !== 'boolean') return null;
              return {
                accepted: parsed.accepted,
                retryable: parsed.retryable === true,
                ...(parsed.code ? { code: parsed.code } : {}),
                ...(parsed.feedback ? { feedback: parsed.feedback } : {}),
              };
            } catch {
              return null;
            }
          },
        }
        : {}),
      // joint-v1: a mutating action runs only after its intent is durable in
      // this process's journal. The host event stream alone cannot order a side
      // effect against host persistence (KACC-02).
      intentBarrier: async (input: { request: { userId: string; requestId: string; runtimeSessionId: string }; call: { id: string; name: string }; sequence: number }) => {
        await appendRuntimeIntent(input.request.userId, {
          requestId: input.request.requestId,
          runtimeSessionId: input.request.runtimeSessionId,
          actionRef: input.call.id,
          toolName: input.call.name,
          sequence: input.sequence,
        });
      },
    });
    try {
      for await (const event of kernel.run(kernelRequest, opts)) {
        yield kernelEventToRuntimeEnvelope(event);
      }
    } finally {
      const snapshot = timing.snapshot();
      await appendRuntimeExecutionMetric(kernelRequest.userId, {
        kind: 'execution',
        request_id: kernelRequest.requestId,
        runtime_session_id: kernelRequest.runtimeSessionId,
        ...(kernelRequest.traceId ? { trace_id: kernelRequest.traceId } : {}),
        execution_route: executionRoute,
        phase_elapsed_ms: { ...snapshot.phaseElapsedMs } as Record<string, number>,
        model_wait_ms: snapshot.durations.modelWaitMs,
        sum_tool_span_ms: snapshot.durations.sumToolSpanMs,
        tool_gap_ms: snapshot.durations.toolGapMs,
        total_ms: snapshot.durations.totalMs,
        foreground_model_requests: snapshot.counters.foregroundModelRequests,
        background_model_requests: snapshot.counters.backgroundModelRequests,
        model_retries: snapshot.counters.modelRetries,
        model_attempts: snapshot.counters.foregroundModelRequests,
        tool_calls: snapshot.counters.toolCalls,
        tool_errors: snapshot.counters.toolErrors,
        tool_rejections: snapshot.counters.toolRejections,
        reuse_adoptions: snapshot.counters.reuseCollected ? snapshot.counters.reuseAdoptions : null,
        max_concurrent_tools: snapshot.maxConcurrentTools,
        usage_reported: snapshot.usage.foreground.reported,
        ...(snapshot.usage.foreground.inputTokens !== undefined
          ? { input_tokens: snapshot.usage.foreground.inputTokens } : {}),
        ...(snapshot.usage.foreground.outputTokens !== undefined
          ? { output_tokens: snapshot.usage.foreground.outputTokens } : {}),
        ...(snapshot.usage.foreground.cacheReadTokens !== undefined
          ? { cache_read_tokens: snapshot.usage.foreground.cacheReadTokens } : {}),
        ...(snapshot.usage.foreground.cacheWriteTokens !== undefined
          ? { cache_write_tokens: snapshot.usage.foreground.cacheWriteTokens } : {}),
        created_at: new Date().toISOString(),
      });
    }
  }, {
    disposeSession: (userId: string, runtimeSessionId: string) => modelAdapter?.disposeSession?.(userId, runtimeSessionId),
    dispose: () => modelAdapter?.dispose?.(),
  });
}

export function createDefaultNativeRuntimeExecutor(
  deps: Pick<NativeRuntimeExecutorDeps, 'modelAdapter' | 'provider' | 'kernelFactory' | 'hostToolClient'> = {},
): RuntimeExecutor {
  const modelAdapter = deps.modelAdapter ?? createRuntimeModelAdapter({
    provider: deps.provider ?? createCogSeedRuntimeProvider(),
  });
  return createNativeRuntimeExecutor({
    modelAdapter,
    ...(deps.kernelFactory ? { kernelFactory: deps.kernelFactory } : {}),
    ...(deps.hostToolClient ? { hostToolClient: deps.hostToolClient } : {}),
    toolRunnerFactory: (request) => createRuntimeToolRunner({
      userId: request.userId,
      runtimeSessionId: request.runtimeSessionId,
      requestId: request.requestId,
      ...(request.agentId ? { agentId: request.agentId } : {}),
      allowedRoots: request.readOnlyRoots,
      writableRoots: request.writableRoots,
      ...(request.workspaceRoot ? { workspaceRoot: request.workspaceRoot } : {}),
      pcDir: PC_ROOT,
      toolPolicy: request.toolPolicy,
      ...(request.serviceExecution ? { serviceExecution: true as const } : {}),
      capabilities: request.capabilities,
      allowedSkillIds: request.allowedSkillIds,
      skillVersionPins: request.skillVersionPins,
      connectorManager: cogseedConnectorManager,
      kbManager: cogseedKbManager,
      ...(deps.hostToolClient ? { hostToolClient: deps.hostToolClient } : {}),
      ...(!deps.hostToolClient ? { authorizeHistorySources: async (sources: readonly RuntimeHistorySourceCoordinate[], signal?: AbortSignal | null) => {
        if (signal?.aborted) return null;
        const { authorizeRuntimeHistorySources } = await import('../cogseed_backend/result-source-authorization');
        const authority = await authorizeRuntimeHistorySources(request.userId, request, sources);
        return signal?.aborted ? null : authority;
      }, authorizeResultSource: async (ref: string, signal?: AbortSignal | null) => {
        if (signal?.aborted) return null;
        const { authorizeRuntimeResultSource } = await import('../cogseed_backend/result-source-authorization');
        const authority = await authorizeRuntimeResultSource(request.userId, request, ref);
        return signal?.aborted ? null : authority;
      } } : {}),
      maxInlineToolResultTokens: DEFAULT_RUNTIME_KERNEL_CONFIG.maxInlineToolResultChars,
    }),
  });
}
