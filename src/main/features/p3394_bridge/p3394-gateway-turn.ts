/**
 * P3394 external-agent turn runner (group-chat dispatch path).
 *
 * Agents created through the agent-modal 「外接」tab carry
 * runtime.kind === 'p3394-gateway'. Their turns go through the bridge
 * outbound hub to the managed p3394-gateway node — the SAME protocol
 * path any external Agent uses, so one implementation covers Hermes,
 * Claude Code, Codex, OpenClaw, WorkBuddy and user-built agents.
 */

import { detectOne } from '../local_agents/registry.js';
import { gatewayDispatchBlock } from './gateway-dispatch-gate.js';
import { getP3394BridgeHandle, getP3394OutboundHub } from './app-wiring';
import { buildP3394OutboundEnvelope } from '../cogseed_backend/p3394-host-adapter';
import type { P3394OutboundReference } from '../cogseed_backend/p3394-host-adapter';
import { p3394ExternalGatewayIdFor, startExternalGateway, listExternalGateways } from './external-gateways';
import * as path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { createLogger } from '../../logger';
import { t } from '../../i18n';
import { foregroundReplyMatches, validateHostExecutionBinding, type P3394HostExecutionBinding, type P3394ParentInvocationBinding } from './outbound-outbox';
import { captureSessionAccountGuard, verifyStoredToolInvocation } from '../../model/core-agent/session-store';
import type { P3394BackgroundAccepted } from './background-jobs';
import { p3394GatewayErrorDetail, type P3394Envelope } from './envelope';
import { assertSessionBinding } from './session-store';
import { captureP3394WorkspaceScope } from './workspace-scope';

const log = createLogger('p3394-bridge:gateway-turn');

/** Shared actual foreground business mapper. Historical callers must supply
 * independently retained known plaintext, never child prose as authority. */
export function mapP3394ForegroundResult(text: string): P3394GatewayTurnResult {
  const error = p3394GatewayErrorDetail(text);
  return error ? {text:'',error,failureKind:'runtime',failureCode:'p3394_gateway_error',infrastructureFailure:true} : {text:text.trim()};
}

export interface P3394GatewayTurnResult {
  text: string;
  error?: string;
  aborted?: boolean;
  /** Actual hub send barrier phase, retained across local coordinator aborts. */
  deliveryPhase?: 'pre_send' | 'uncertain';
  /** Transport receipt only, never a remote termination claim. */
  cancelDelivery?: 'delivered' | 'failed';
  produced?: string[];
  failureKind?: string;
  failureCode?: string;
  infrastructureFailure?: boolean;
  /** Set when the peer accepted the task as a background job instead of holding
   *  the turn open. `text` then carries the acceptance notice; the result is
   *  delivered later through the hub's phase-2 channel. */
  background?: P3394BackgroundAccepted;
  /** Settled-reply metrics from the reply envelope's CLI-reported usage
   *  (payload.metadata.usage — claude gateway runtime) plus local timing.
   *  Absent when the gateway/cli reported no usage (older gateways, CLIs
   *  without usage disclosure). */
  metrics?: {
    startedAt: number;
    firstTokenAt: number | null;
    completedAt: number;
    usage?: {
      inputTokens?: number;
      outputTokens?: number;
      cacheReadTokens?: number;
      cacheWriteTokens?: number;
      costUsd?: number;
    };
    model?: string;
  };
}

export interface P3394GatewayTurnInput {
  /** Retained host source fence; not part of the outgoing envelope. */
  beforeDispatch?: () => void;
  uid: string;
  cid: string;
  agent: { agent_id: string; name?: string };
  /** CogSeed attempt correlation. It is not exposed to the remote model. */
  executionId?: string;
  turnId?: string;
  runId?: string;
  rootTaskId?: string;
  observedTaskId?: string;
  workflowStepId?: string;
  workflowRunId?: string;
  workflowAttempt?: number;
  parentInvocation?: P3394ParentInvocationBinding;
  sourceMessageId?: string;
  fromActorId?: string;
  nested?: boolean;
  outputDelivery?: 'final' | 'process';
  cli: string;
  prompt: string;
  /** Working directory to pass to the external agent/gateway (its CLI cwd).
   *  Without this an external agent may fall back to `/` and lose its
   *  project workspace context. */
  workingDir?: string;
  /** Per-task reasoning effort (unified execution entry). Carried in the
   *  envelope's CogSeed-private extensions.execution_prefs; claude (env) and
   *  codex (thread config) gateway runtimes consume it. */
  reasoningEffort?: 'off' | 'low' | 'high';
  /** Per-task model pick (unified execution entry · external-agent control).
   *  Carried in extensions.execution_prefs.model; claude (--model) and codex
   *  (thread/start model) gateway runtimes consume it. */
  model?: string;
  /** T1 引用信封化：本轮消息携带的结构化引用快照，进信封
   *  payload.metadata.references（正文文本已含人类可读版）。 */
  references?: P3394OutboundReference[];
  signal?: AbortSignal;
  /** Positive-integer process id of the external agent's gateway process,
   *  when the transport can surface one. Validated at the bus boundary. */
  onProcessInfo?: (pid: number) => void;
  onCoordinatorActivity?: (event: { kind: string;callId?:string;deadline?:number }) => void;
  onBackgroundProgress?: NonNullable<import('#core-agent').ToolContext['emitProgress']>;
  onProcess?: (data: Record<string, unknown>) => void;
}

/** Host-local foreground origin proof. Neither branch accepts wire authority. */
type ForegroundOrigin =
  | { kind: 'conversation'; assertCurrent: () => void; bind: (sessionId: string, cid: string) => Promise<void> }
  | { kind: 'host-outbox'; assertCurrent: () => void; binding: P3394HostExecutionBinding };

/**
 * Runs one conversation turn against the agent's P3394 gateway node.
 * Auto-starts the managed gateway when the node is offline (self-heal).
 */
export async function runP3394GatewayTurn(input: P3394GatewayTurnInput): Promise<P3394GatewayTurnResult> {
  // Declared proof (including invalid falsey/undefined values) must never be
  // downgraded into an unbound legacy send when execution identity is absent.
  const hasNewBindingMetadata = ['workflowRunId', 'workflowAttempt', 'parentInvocation']
    .some(field => field in input);
  const hostBinding: P3394HostExecutionBinding | undefined = input.executionId ? {
    uid: input.uid, cid: input.cid, actorId: input.agent.agent_id,
    turnId: input.turnId, executionId: input.executionId,
    ...(input.runId ? { runId: input.runId } : {}),
    ...(input.rootTaskId ? { rootTaskId: input.rootTaskId } : {}),
    ...(input.observedTaskId ? { observedTaskId: input.observedTaskId } : {}),
    ...(input.workflowStepId !== undefined ? { workflowStepId: input.workflowStepId } : {}),
    ...('workflowRunId' in input ? { workflowRunId: input.workflowRunId } : {}),
    ...('workflowAttempt' in input ? { workflowAttempt: input.workflowAttempt } : {}),
    ...('parentInvocation' in input ? { parentInvocation: Object.freeze({ ...input.parentInvocation }) } : {}),
    ...(input.sourceMessageId ? { sourceMessageId: input.sourceMessageId } : {}),
    ...(input.fromActorId ? { fromActorId: input.fromActorId } : {}),
    ...(input.nested !== undefined ? { nested: input.nested } : {}),
    ...(input.outputDelivery ? { outputDelivery: input.outputDelivery } : {}),
  } : undefined;
  // Snapshot/validate LOCAL authority before the first await. No binding is
  // serialized by buildEnvelope. Recheck the durable SDK call again immediately
  // before send so a swallowed append cannot establish a restart guarantee.
  const verifyParent = () => {
    try {
      if (hasNewBindingMetadata && !hostBinding?.parentInvocation) throw new Error('p3394_host_binding_invalid');
      if (hostBinding && !validateHostExecutionBinding(hostBinding)) throw new Error('p3394_host_binding_invalid');
      const parent = hostBinding?.parentInvocation;
      if (parent?.sessionId !== undefined && !input.turnId) throw new Error('p3394_host_binding_invalid');
      if (parent?.sessionId !== undefined) verifyStoredToolInvocation(hostBinding!.uid, {
        sessionId: parent.sessionId, toolUseId: parent.toolUseId, toolName: parent.toolName, turnId: parent.turnId!,
      });
    } catch {
      // This check runs before sendAndWait, so zero wire effect is known.
      // Do not log private file errors or misclassify them as wire uncertainty.
      throw Object.assign(new Error('p3394_parent_invocation_invalid'), { deliveryPhase: 'pre_send' as const });
    }
  };
  let terminalBackground: import('./outbound-hub').P3394OutboundWaitOptions['terminalBackground'];
  try {
    verifyParent();
    if(hostBinding?.parentInvocation) {
      const receipts=await import('../group_chat/execution-receipts');
      await receipts.assertOriginalExternalAdmission(input.uid,hostBinding);
      terminalBackground=async(accepted,text)=>{
        const account=captureSessionAccountGuard(input.uid);account();
        await receipts.retainOriginalExternalAcceptanceForBinding(input.uid,hostBinding,text,accepted.job_id);
        const job=(await import('./background-job-store')).getBackgroundJob(input.uid,accepted.job_id);
        if(!job)throw Object.assign(new Error('p3394_background_lease_missing'),{deliveryPhase:'uncertain'});
        let progress:Awaited<ReturnType<typeof import('./background-recovery')['createOriginalBackgroundProgress']>>;
        try {progress=await(await import('./background-recovery')).createOriginalBackgroundProgress(input.uid,job);}
        catch(error) {
          account();
          // A fast known terminal may become durable while the pending lease's
          // async owner proof runs. No lease is needed then. Revalidate the
          // exact CURRENT LOCAL owner; never absorb revoke/generation/unknown
          // failures, mint a terminal lease or retire the original waiter.
          const latest=(await import('./background-job-store')).getBackgroundJob(input.uid,accepted.job_id);account();
          if(!latest||latest.hostBindingError||!isDeepStrictEqual(latest.hostBinding,hostBinding)
            ||latest.state!=='finished'||!latest.result||!['completed','failed'].includes(latest.result.outcome))throw error;
          const current=await(await import('./app-wiring')).captureBackgroundCallbackOwner(input.uid,latest);account();current();
          if(input.signal?.aborted)throw Object.assign(new Error('p3394_background_lease_aborted'),{deliveryPhase:'uncertain'});
          return;
        }
        account();
        if(input.signal?.aborted)throw Object.assign(new Error('p3394_background_lease_aborted'),{deliveryPhase:'uncertain'});
        input.onBackgroundProgress?.(progress);
        input.onCoordinatorActivity?.({kind:'background_wait',callId:hostBinding.executionId,deadline:Date.parse(job.deadline)});
      };
    }
  } catch {
    return { text: '', error: 'p3394_parent_invocation_invalid', failureCode: 'p3394_parent_invocation_invalid',
      failureKind: 'config', deliveryPhase: 'pre_send' };
  }
  // 已知 CLI → 预设节点 id；未知（自研网关自报的 agent_id）→ 直接用该 id
  // （注册表里存在即视为可协作节点）。
  const presetNodeId = p3394ExternalGatewayIdFor(input.cli);
  const nodeId = presetNodeId ?? String(input.cli || '').trim();
  if (!nodeId) {
    return { text: '', error: 'p3394_unsupported_cli: ' + input.cli, failureKind: 'runtime', failureCode: 'p3394_unsupported_cli' };
  }
  // The gateway spawns the CLI itself, so the runner's dispatch gate never runs
  // on this path — a retired/disabled agent would otherwise stay reachable.
  const blocked = await gatewayDispatchBlock(input.uid, input.agent.agent_id || nodeId);
  if (blocked) return { text: '', ...blocked };
  const hub = getP3394OutboundHub();
  if (!hub) {
    return {
      text: '',
      error: 'p3394_bridge_unavailable',
      failureKind: 'runtime',
      failureCode: 'p3394_bridge_unavailable',
      // The bridge is not wired at all — nothing this turn can fix.
      infrastructureFailure: true,
    };
  }
  const prompt = String(input.prompt || '').trim();
  if (!prompt) {
    return { text: '', error: 'p3394_empty_prompt' };
  }

  let workspace: Awaited<ReturnType<typeof captureP3394WorkspaceScope>>;
  try {
    workspace = await captureP3394WorkspaceScope(input.uid, input.cid, nodeId === 'codex'
      ? { workingDir: input.workingDir, agentId: input.agent.agent_id } : undefined, true);
  } catch {
    return { text: '', error: 'p3394_workspace_scope_changed', failureKind: 'config',
      failureCode: 'p3394_workspace_scope_changed', deliveryPhase: 'pre_send' };
  }
  let origin: ForegroundOrigin;
  try {
    const handle = getP3394BridgeHandle();
    if (!handle || handle.ownerUserId !== input.uid || typeof handle.assertCurrentAccount !== 'function') throw new Error('p3394_original_conversation_unproven');
    const assertCurrent = () => { handle.assertCurrentAccount!(); };
    assertCurrent();
    if (workspace && hostBinding) origin = { kind: 'host-outbox', assertCurrent, binding: hostBinding };
    else if (process.env.COGSEED_P3394_CONVERSATION !== '0' || typeof handle.bindSessionCid === 'function') {
      if (typeof handle.bindSessionCid !== 'function') throw new Error('p3394_session_binding_unavailable');
      const bind = handle.bindSessionCid.bind(handle);
      origin = { kind: 'conversation', assertCurrent, bind: async (sessionId, cid) => {
        assertCurrent();
        const pending = bind(sessionId, cid);
        // A void/best-effort implementation is not a durability capability.
        if (!pending || typeof (pending as Promise<void>).then !== 'function') throw new Error('p3394_session_binding_unavailable');
        await pending; assertCurrent();
      } };
    } else {
      // Native/task mode may use the existing outbox guarantee, but only with
      // an actual supplied UI turn and execution. Never invent either id.
      if (!hostBinding || !input.turnId || typeof hub.findHostExecution !== 'function') throw new Error('p3394_original_conversation_unproven');
      origin = { kind: 'host-outbox', assertCurrent, binding: hostBinding };
    }
  } catch {
    return { text: '', error: 'p3394_original_conversation_unproven', failureKind: 'config',
      failureCode: 'p3394_original_conversation_unproven', deliveryPhase: 'pre_send' };
  }

  return await sendGatewayTurn({
    input, presetNodeId, nodeId, hub, prompt, workspace, origin, verifyParent, hostBinding,
    terminalBackground
  });
}

function prepareGatewayEnvelope(nodeId: string, prompt: string, workspace: Awaited<ReturnType<typeof captureP3394WorkspaceScope>>, input: P3394GatewayTurnInput) {
  const buildEnvelope = () => buildP3394OutboundEnvelope(nodeId, prompt, 'gateway-turn', {
    scopeKey: workspace?.key ?? input.cid,
    ...(workspace?.codexWorkspace ? { codexWorkspace: true } : {}),
    ...(workspace?.codexThreadName ? { codexThreadName: workspace.codexThreadName } : {}),
    ...(input.references && input.references.length ? { references: input.references } : {}),
    ...(input.workingDir ? { workingDir: input.workingDir } : {}),
    ...((input.reasoningEffort || input.model)
      ? { executionPrefs: {
          ...(input.reasoningEffort ? { reasoningEffort: input.reasoningEffort } : {}),
          ...(input.model ? { model: input.model } : {}),
        } }
      : {}),
  });
  return buildEnvelope;
}

function createGatewayMetrics(input: P3394GatewayTurnInput) {
  const turnStartedAt = Date.now();
  let firstTokenAt: number | null = null;
  const extractReplyMetrics = (completedAt: number, replyEnvelope: unknown) => {
    const meta = (replyEnvelope as { payload?: { metadata?: { usage?: Record<string, unknown>; model?: unknown } } } | undefined)
      ?.payload?.metadata;
    const raw = meta?.usage;
    const usageIn = (raw && typeof raw === 'object') ? raw : undefined;
    const usage: NonNullable<NonNullable<P3394GatewayTurnResult['metrics']>>['usage'] = {};
    if (typeof usageIn?.input === 'number') usage.inputTokens = usageIn.input;
    if (typeof usageIn?.output === 'number') usage.outputTokens = usageIn.output;
    if (typeof usageIn?.cacheRead === 'number') usage.cacheReadTokens = usageIn.cacheRead;
    if (typeof usageIn?.cacheCreate === 'number') usage.cacheWriteTokens = usageIn.cacheCreate;
    if (typeof usageIn?.costUsd === 'number') usage.costUsd = usageIn.costUsd;
    const model = (typeof usageIn?.model === 'string' && usageIn.model) || (typeof meta?.model === 'string' ? meta.model : '');
    const hasUsage = Object.keys(usage).length > 0;
    return {
      startedAt: turnStartedAt,
      firstTokenAt,
      completedAt,
      ...(hasUsage ? { usage } : {}),
      ...(model ? { model } : {}),
    };
  };
  const markFirstToken = () => { if (firstTokenAt === null) firstTokenAt = Date.now(); };
  return { extractReplyMetrics, markFirstToken };
}

function createGatewayRecovery({ input, presetNodeId, nodeId, hub, desiredWorkspaceRoot, reserve }: {
  input: P3394GatewayTurnInput;
  presetNodeId: string;
  nodeId: string;
  hub: NonNullable<ReturnType<typeof getP3394OutboundHub>>;
  desiredWorkspaceRoot: string;
  reserve: () => boolean;
}) {
  const recoverGateway = async (): Promise<P3394GatewayTurnResult | null> => {
    if (input.signal?.aborted) return { text: '', aborted: true, deliveryPhase: 'pre_send' };
    if (!presetNodeId) {
      return {
        text: '',
        error: '节点未接入：' + nodeId + ' 不在线且不是 CogSeed 可自动托管的 CLI。请让对方启动网关（p3394-gateway）后重试。',
        // Needs the peer or the user to act and nothing was executed: report a
        // pre-execution config failure instead of a runtime crash.
        failureKind: 'config',
        failureCode: 'p3394_node_offline',
      };
    }
    if (!reserve()) {
      return { text: '', error: 'p3394_gateway_workspace_busy',
        failureKind: 'config', failureCode: 'p3394_gateway_workspace_busy' };
    }
    input.onProcess?.({ type: 'progress', text: '正在唤起 ' + (input.agent.name || nodeId) + ' 的 P3394 网关…' });
    const detected = await detectOne(input.cli as never);
    if (input.signal?.aborted) return { text: '', aborted: true, deliveryPhase: 'pre_send' };
    // 区分「未安装」与「网关未起」：二进制缺失（not_found，path 为空）时
    // 直接快速失败——启动网关只会得到 spawn ENOENT / 15s 注册超时。探测
    // 失败但路径存在（version_unknown 等）仍照常尝试，让网关去实测。
    if (!detected || !detected.path) {
      return {
        text: '',
        error: '节点未接入：未在本机检测到 ' + input.cli + ' 命令。请先安装/配置该 CLI 后再试。',
        failureKind: 'config',
        failureCode: 'p3394_cli_not_found',
      };
    }
    const started = await startExternalGateway({
      cli: input.cli,
      binPath: detected.path,
      ...(input.agent.name ? { alias: input.agent.name } : {}),
      ...(input.workingDir ? { workspaceRoot: input.workingDir } : {}),
    });
    if (input.signal?.aborted) return { text: '', aborted: true, deliveryPhase: 'pre_send' };
    if (started.ok === false) {
      return {
        text: '',
        error: '节点未接入：' + started.error + '。请在 AI 团队 → 新建智能体 → 外接 里重新接入该智能体。',
        failureKind: 'config',
        failureCode: 'p3394_gateway_start_failed',
      };
    }
    if (desiredWorkspaceRoot && (!started.value.workspace_root || !path.isAbsolute(started.value.workspace_root)
      || path.resolve(started.value.workspace_root) !== desiredWorkspaceRoot)) {
      // Per-CLI manager coalescing may return another caller's root. Treat
      // that as a pre-execution configuration conflict, never permission to send.
      return { text: '', error: 'p3394_gateway_workspace_mismatch',
        failureKind: 'config', failureCode: 'p3394_gateway_workspace_mismatch' };
    }
    return null;
  };
  return recoverGateway;
}

async function sendGatewayTurn({
  input, presetNodeId, nodeId, hub, prompt, workspace, origin, verifyParent, hostBinding,
  terminalBackground
}: {
  input: P3394GatewayTurnInput;
  presetNodeId: string;
  nodeId: string;
  hub: NonNullable<ReturnType<typeof getP3394OutboundHub>>;
  prompt: string;
  workspace: { codexWorkspace?: boolean; key: string; assertCurrent: () => void; assertGateway: () => void; codexThreadName: string; };
  origin: ForegroundOrigin;
  verifyParent: () => void;
  hostBinding: P3394HostExecutionBinding;
  terminalBackground: (accepted: P3394BackgroundAccepted, text: string) => Promise<void>;
}): Promise<P3394GatewayTurnResult> {
  let existingWire = false;
  let workspaceReservation: ReturnType<typeof hub.tryReservePeerWorkspaceChange> = null;
  const desiredWorkspaceRoot = input.workingDir && path.isAbsolute(input.workingDir)
    ? path.resolve(input.workingDir) : undefined;
  const recoverGateway = createGatewayRecovery({ input, presetNodeId, nodeId, hub, desiredWorkspaceRoot, reserve: () => Boolean(workspaceReservation ??= hub.tryReservePeerWorkspaceChange(nodeId)) });

  // One logical attempt owns one immutable envelope. Conflict waits and
  // known pre-send self-heal reuse it; a wire ambiguity is never retried.
  const buildEnvelope = prepareGatewayEnvelope(nodeId, prompt, workspace, input);
  let envelope: ReturnType<typeof buildEnvelope>;
  let streamed = false;
  // 同一助手、空间与对端会复用稳定的 P3394 会话（session-store），outbound
  // hub 同一时刻只允许该会话一条在途信封。若上一条 turn 还没收到回复，本条
  // sendAndWait 会抛 p3394_session_conflict —— 不能立刻判死（用户看到的就是
  // "第二条消息不回复/失败"），应等待上一轮排空后再发。等待上限独立封顶
  // （hub 回复超时是 12 分钟，排队不该让用户空等这么久），且与用户的 abort
  // 联动：取消立即返回，不拖满等待窗口。
  const SESSION_CONFLICT_WAIT_CAP_MS = 60_000;
  // 回合计时/用量：startedAt 在首轮发送前打点；firstTokenAt 以首个 delta 帧
  // 为准（无流式的 CLI 保持 null）；usage 来自回复信封的
  // payload.metadata.usage（CLI 自报，数字字段）。
  const { extractReplyMetrics, markFirstToken } = createGatewayMetrics(input);
  const send = async (): Promise<{ text: string; replyEnvelope?: P3394Envelope; background?: P3394BackgroundAccepted }> => {
    let waited = false;
    for (;;) {
      if (input.signal?.aborted) {
        const abortError = Object.assign(new Error('p3394_aborted'), { deliveryPhase: 'pre_send' as const });
        (abortError as Error & { aborted?: boolean }).aborted = true;
        throw abortError;
      }
      try {
        // The background phase-2 sink must land in this turn's conversation,
        // not a second P3394-derived one. Bind before sending; the hub also
        // persists the mapping with the job so replay survives a restart.
        try {
          origin.assertCurrent(); workspace?.assertCurrent();
          if (origin.kind === 'conversation' && (!workspace || existingWire)) await origin.bind(envelope.session_id, input.cid);
        }
        catch {
          // Binding persistence is a pre-wire admission barrier. Neither a
          // synchronous failure nor a rejected Promise authorizes a send/retry.
          throw Object.assign(new Error('p3394_session_binding_failed'), { deliveryPhase: 'pre_send' as const });
        }
        if (input.signal?.aborted) throw Object.assign(new Error('p3394_aborted'), { deliveryPhase: 'pre_send' as const });
        const reservation = workspaceReservation;
        const onStream = (event: import('./outbound-hub').P3394OutboundStreamEvent) => {
          if (input.signal?.aborted) return;
          // progress 帧（openclaw 的 [skills]/[tools] 过程日志、claude 的
          // 工具调用/思考结构化事件等）→ process rail；不置 streamed，正文
          // 仍由终态回复一次性落地。
          if (event.kind === 'progress') {
            input.onProcess?.({
              type: 'progress',
              text: event.text,
              ...((event as { event?: unknown }).event
                ? { event: (event as { event: unknown }).event }
                : {}),
            });
            return;
          }
          markFirstToken();
          streamed = true;
          input.onProcess?.({ type: 'delta', text: event.text });
        };
        verifyParent();
        const verifyOrigin = () => {
          input.beforeDispatch?.();
          try {
            origin.assertCurrent(); workspace?.assertCurrent();
            if (existingWire) assertSessionBinding(workspace?.key ?? input.cid, nodeId, envelope.session_id);
            workspace?.assertGateway?.();
            if (workspace?.codexWorkspace && (envelope.extensions?.codex_workspace !== true
              || envelope.extensions?.working_dir !== input.workingDir)) throw new Error('p3394_codex_scope_changed');
            if (origin.kind === 'host-outbox') {
              // sendAndWait writes its submitted snapshot before invoking this
              // existing pre-wire barrier. Verify those real durable bytes; an
              // in-memory binding argument alone cannot authorize wire traffic.
              const record = hub.findHostExecution(origin.binding);
              if (!record || record.status !== 'submitted' || record.peer !== nodeId || record.message_id !== envelope.message_id
                || !isDeepStrictEqual(record.hostBinding, origin.binding) || !isDeepStrictEqual(record.envelope, envelope)) {
                throw Object.assign(new Error('p3394_original_conversation_unproven'), { deliveryPhase: 'pre_send' as const });
              }
            }
          } catch {
            throw Object.assign(new Error('p3394_original_conversation_unproven'), { deliveryPhase: 'pre_send' as const });
          }
        };
        const options = { signal: input.signal, ...(hostBinding ? { hostBinding } : {}), ...(terminalBackground ? { terminalBackground } : {}),
          ...(workspace && !hostBinding && !existingWire ? { replyConversation: { uid: input.uid, cid: input.cid } } : {}),
          authorizeBeforeSend: async () => {
            verifyOrigin();
            if (terminalBackground) await (await import('../group_chat/execution-receipts')).assertOriginalExternalAdmission(input.uid, hostBinding!);
            verifyOrigin(); return verifyOrigin;
          } };

        const pending = reservation ? reservation.sendAndWait(envelope, onStream, options) : hub.sendAndWait(nodeId, envelope, onStream, options);
        workspaceReservation = null;
        const reply = await pending;
        return { text: reply.text.trim(), replyEnvelope: reply.envelope, ...(reply.background ? { background: reply.background } : {}) };
      } catch (firstError) {
        const message = firstError instanceof Error ? firstError.message : String(firstError);
        if (message === 'p3394_session_conflict' && !waited) {
          // 上一条同会话 turn 仍在途：提示用户正在排队，等其排空后重发。
          waited = true;
          input.onProcess?.({ type: 'progress', text: '上一轮对话尚未完成，正在等待后继续…' });
          const drained = await hub.waitForSessionFree(envelope.session_id, SESSION_CONFLICT_WAIT_CAP_MS, input.signal);
          if (input.signal?.aborted) {
            const abortError = Object.assign(new Error('p3394_aborted'), { deliveryPhase: 'pre_send' as const });
            (abortError as Error & { aborted?: boolean }).aborted = true;
            throw abortError;
          }
          if (!drained) throw firstError; // 上一轮一直未回（达到上限）→ 按原冲突处理
          continue;
        }
        throw firstError;
      }
    }
  };
  try {
    // Reconcile the local attempt BEFORE any manager recovery/rebind. A restart
    // must not relaunch a gateway merely because its original reply is unknown.
    const existing = hostBinding ? hub.findHostExecution?.(hostBinding) : undefined;
    if (existing && existing.peer !== nodeId) throw new Error('p3394_host_binding_peer');
    if (existing && existing.status !== 'failed') {
      throw Object.assign(new Error('p3394_execution_uncertain'), { deliveryPhase: 'uncertain' });
    }
    if (existing) {
      try {
        assertSessionBinding(workspace?.key ?? input.cid, nodeId, existing.envelope.session_id);
      } catch {
        return { text: '', error: 'p3394_workspace_scope_changed', failureKind: 'config',
          failureCode: 'p3394_workspace_scope_changed', deliveryPhase: 'pre_send' };
      }
    }
    existingWire = !!existing;
    envelope = existing?.envelope || buildEnvelope();
    const peers = await import('./app-wiring').then((m) => m.listP3394Peers());
    let peer = peers.find((candidate) => candidate.agent_id === nodeId);
    if (!peer || peer.endpoints.length === 0) {
      const recoveryError = await recoverGateway();
      if (recoveryError) return recoveryError;
    } else if (presetNodeId && desiredWorkspaceRoot) {
      // Online does not mean this long-lived gateway permits the current
      // conversation workspace. Reuse its owning manager's existing root check;
      // never broaden the gateway sandbox or restart an unmanaged peer.
      const managed = listExternalGateways().find(gateway => gateway.cli === input.cli && gateway.running);
      if (managed && (!managed.workspace_root || !path.isAbsolute(managed.workspace_root) || path.resolve(managed.workspace_root) !== desiredWorkspaceRoot)) {
        const recoveryError = await recoverGateway();
        if (recoveryError) return recoveryError;
        peer = (await import('./app-wiring').then(m => m.listP3394Peers())).find(candidate => candidate.agent_id === nodeId);
      }
    }

    input.onCoordinatorActivity?.({ kind: 'activity' });
    // G-18：网关进程 pid 数据源——hello 自报进注册表（gateway_pid），turn
    // 开始即喂给内存协调器（正整数，与 bus 边界同一校验）。
    if (typeof peer?.gateway_pid === 'number' && Number.isInteger(peer.gateway_pid) && peer.gateway_pid > 0) {
      input.onProcessInfo?.(peer.gateway_pid);
    }
    input.onProcess?.({ type: 'progress', text: '正在通过 P3394 与 ' + (input.agent.name || nodeId) + ' 协作…' });

    let result: { text: string; replyEnvelope?: P3394Envelope; background?: P3394BackgroundAccepted };
    try {
      result = await send();
    } catch (firstError) {
      const failure = firstError as { deliveryPhase?: string; recoveryAllowed?: boolean };
      // Only the hub's explicit pre-wire classification permits self-heal.
      // ECONNRESET/ECONNREFUSED after channel.send are NOT proof of non-execution.
      if (failure.deliveryPhase !== 'pre_send' || !failure.recoveryAllowed || !presetNodeId) throw firstError;
      const recoveryError = await recoverGateway();
      if (recoveryError) return recoveryError;
      result = await send();
    }
    // An in-flight result cannot renew a revoked workspace. The wire has
    // already run, so a stale text-only reply must not trigger self-heal.
    workspace?.assertCurrent();
    // 决策 2 两段式：第一段 accepted 不是任务结果，回合以「已转后台」收尾；
    // 第二段由 hub 的独立通道回填到同一会话，不占用本条 waiter 的 12 分钟。
    if (result.background) {
      const note = result.text || t('p3394.background.accepted', { job_id: result.background.job_id });
      input.onProcess?.({ type: 'final', text: note });
      return {
        text: note,
        background: result.background,
        metrics: extractReplyMetrics(Date.now(), result.replyEnvelope),
      };
    }
    // 网关错误信不是成果：先转失败，再谈 delta/final 与用量。
    const mapped = mapP3394ForegroundResult(result.text);
    const gatewayError = mapped.error;
    if (gatewayError) {
      log.warn('P3394 gateway reported a runtime error in its reply', {
        cli: input.cli,
        nodeId,
        error: gatewayError,
      });
      return mapped;
    }
    let produced: string[] | undefined;
    const reply = result.replyEnvelope;
    if (reply?.payload?.parts?.some(part => part.type === 'resource' || part.type === 'artifact')) {
      if (!foregroundReplyMatches(reply, envelope, nodeId)) throw new Error('p3394_output_unverified');
      const assertCurrent = () => {
        origin.assertCurrent();
        workspace?.assertCurrent();
        if (input.signal?.aborted) throw new Error('p3394_aborted');
      };
      const { retainPeerOutputs } = await import('./peer-outputs');
      produced = await retainPeerOutputs(input.uid, input.cid, reply.payload.parts, assertCurrent);
      assertCurrent();
    }
    // Legacy/oneshot gateways have no stream frames; preserve their original
    // one-shot rendering. A streaming gateway already emitted every chunk,
    // so sending the full body as another delta would duplicate the reply.
    if (!streamed) input.onProcess?.({ type: 'delta', text: result.text });
    input.onProcess?.({ type: 'final', text: result.text });
    return { text: result.text, ...(produced ? { produced } : {}), metrics: extractReplyMetrics(Date.now(), result.replyEnvelope) };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    log.warn('P3394 gateway turn failed', { cli: input.cli, nodeId, error: message });
    if (message === 'p3394_parent_invocation_invalid' || message === 'p3394_session_binding_failed' || message === 'p3394_original_conversation_unproven') return {
      text: '', error: message, failureKind: 'config', failureCode: message, deliveryPhase: 'pre_send',
    };
    if (input.signal?.aborted) {
      const cancelDelivery = (error as { cancelDelivery?: 'delivered' | 'failed' }).cancelDelivery;
      const deliveryPhase = (error as { deliveryPhase?: 'pre_send' | 'uncertain' }).deliveryPhase;
      return { text: '', aborted: true,
        ...(deliveryPhase === 'pre_send' || deliveryPhase === 'uncertain' ? { deliveryPhase } : {}),
        ...(cancelDelivery ? { cancelDelivery } : {}),
        ...((cancelDelivery === 'failed' || message === 'p3394_cancel_persistence_failed') ? { error: message, failureCode: message } : {}) };
    }
    if (message === 'p3394_gateway_workspace_busy') return { text: '', error: message,
      failureKind: 'config', failureCode: message };
    return {
      text: '',
      error: message,
      failureKind: 'runtime',
      failureCode: (error as { deliveryPhase?: string }).deliveryPhase === 'uncertain'
        || (!(error as { deliveryPhase?: string }).deliveryPhase && !['p3394_session_conflict', 'p3394_reply_timeout'].includes(message))
        ? 'p3394_execution_uncertain' : message.includes('p3394_reply_timeout') ? 'p3394_reply_timeout' : 'p3394_send_failed',
      infrastructureFailure: true,
    };
  } finally {
    workspaceReservation?.release();
  }
}
