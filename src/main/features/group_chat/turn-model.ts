/** Native model setup. The bus still owns admission, stream lifetime and dispatch. */
import { isDeepStrictEqual } from 'node:util';
import { maskId } from '../../util/log-redact';
import { createLogger } from '../../logger';
import type { ChatOptions } from '../../model/client';
import { validateReasoningEffort } from '../../model/reasoning_effort';
import { creatorRuntimeExecutionOptions, getAgentDispatchPolicy } from '../agent-dispatch-policy';
import type { Agent } from '../agents';
import { getThinkingLevel } from '../config';
import type { QueueItem } from './bus';
import { USER_ID, type Actor } from './state';
import { resolveTurnExecutionPolicy } from './turn-execution-policy';
import { appendProcessItem, type ProcessItem } from './turn-process';

const log = createLogger('group_chat.turn-model');

// Normalize the global preference to the supported host levels.
function thinkingLevelForRun(): "off" | "low" | "high" | "auto" {
  return getThinkingLevel();
}

/** 思考展示兜底辅助：本轮模型是否被识别为 reasoning 模型（deepseek/o系/
 * gemini-pro/grok 等全系）。按模型名前缀宽松判定——与
 * model_id_recognition.ts 的规则同源精简。
 * 无显式模型名（execConfig.model 为空）时返回 false，不向未知端点强加 low；
 * 默认链路使用 pi-ai 模型目录的 defaultReasoning。 */
export function _modelSupportsThinkingByDefault(item: QueueItem): boolean {
  const modelId = String(item.execConfig?.model || "").trim().toLowerCase();
  if (!modelId) return false;
  return /^(deepseek|o[134]-|gpt-5|gpt-4\.5|grok-|gemini-(pro|[23].*pro))/.test(modelId)
    || /(thinking|reasoner|qwq)/.test(modelId);
}

/** DeepSeek 官方直连域名判定（纯函数，供测试）。
 *  域名后允许直接结尾：官方文档的 base_url 示例就是裸域名
 *  （https://api.deepseek.com），存储侧 normalizeBaseUrl 又会剥掉尾斜杠——
 *  强制匹配 `/` 会让主流填法永远判 false，官方直连排除失效。 */
export function _isDeepSeekOfficialBaseUrl(url: unknown): boolean {
  return /^https:\/\/(?:[a-z0-9-]+\.)*deepseek\.com(?:\/|$)/i.test(String(url || ""));
}

/** 本轮是否流向 DeepSeek 官方直连端点（自定义 provider 指向
 *  api.deepseek.com）。V4 系模型开推理（带 effort 档位）时正文通道为空
 *  ——中间叙述全部写进 reasoning_content，界面表现为「AI 不说话只调
 *  工具」。中转端点（commandcode 等）收到同样的 reasoning_effort 仍照常
 *  写正文，所以升档兜底必须按端点区分：官方直连的 auto 回合不升 low
 *  ——不传档位时 pi-ai 的 deepseek thinkingFormat 发
 *  thinking:{type:"disabled"}，正文恢复「边说边做」；用户显式选档仍然
 *  生效（思考模式下正文为空是该模型的固有行为）。内置 'deepseek'
 *  provider 不在此列（其 defaultReasoning:'low' 是 V4 服务端 400 规避的
 *  有意设计，见 external-providers.ts 注释）。 */
export function _targetsDeepSeekOfficialApi(uid: unknown, providerId: unknown): boolean {
  const pid = String(providerId || "").trim();
  const u = String(uid || "").trim();
  if (!pid || !u) return false;
  try {
    // 同步读取加密存储（无网络）。延迟 require 避免 bus 模块加载早期拉起
    // auth/paths 整链。
    const runtime = require("../../model/core-agent/custom_provider_runtime") as
      typeof import("../../model/core-agent/custom_provider_runtime");
    if (!runtime.isCustomProviderId(pid)) return false;
    const cp = runtime.findCustomProvider(u, pid);
    return !!cp && _isDeepSeekOfficialBaseUrl(cp.baseUrl);
  } catch {
    return false;
  }
}

/** 解析有效模型声明的思考档位（宿主可表达的子集 off|low|high）。
 *  解析不出就返回 undefined，调用方跳过校验；能力未知不能等同于不支持。
 *  判定与 auth 列表标注共用 model/reasoning_effort.ts 的规则。 */
export async function _declaredReasoningLevelsFor(
  uid: string,
  modelOverride?: { provider?: string; model?: string },
): Promise<string[] | undefined> {
  try {
    const auth = await import("../auth");
    let provider = String(modelOverride?.provider || "").trim();
    let model = String(modelOverride?.model || "").trim();
    if (!provider || !model) {
      const { entries } = await auth.listEntriesForUser(uid);
      const current = entries && entries[0];
      if (!current?.provider || !current?.model) return undefined;
      provider = String(current.provider);
      model = String(current.model);
    }
    const res = await auth.listModelsForUser(uid, provider);
    const hit = (res.models || []).find((m) => m && m.id === model);
    const levels = hit && Array.isArray(hit.reasoningLevels) ? hit.reasoningLevels : undefined;
    return levels && levels.length ? levels : undefined;
  } catch {
    return undefined;
  }
}

interface Launch {
  cid: string;
  actor: Actor;
  item: Readonly<QueueItem>;
  sessionId: string;
  workingDir: string;
  isPersonalRoot: boolean;
  observedBinding: { rootTaskId?: string; observedTaskId?: string };
  turnAgentSpec: Agent | null;
  messageText: string;
  turnImages: NonNullable<ChatOptions['images']>;
  processItems: ProcessItem[];
}

async function prepareImages(uid: string, input: Launch) {
  const { item, cid, processItems } = input;
  let { messageText, turnImages } = input;
  // Vision fallback supplies model-facing image facts and tool guidance only
  // when this turn has images and the receiving model is known to lack vision.
  // With no handler or unknown capability, preserve pass-through behavior.
  if (turnImages.length) {
    const { applyVisionFallbackIfBlind } = await import("../vision_fallback");
    const chatAttachments = await import("../chat_attachments");
    // Enrich inline images with name + on-disk path (processors read the
    // original bytes from disk, not the compressed inline payload).
    // buildAttachmentManifest packs images in attachment order, so pair
    // them positionally; unmatched entries stay anonymous.
    const imageNames: string[] = [];
    for (const rawName of item.attachments || []) {
      const resolved = chatAttachments.resolveAttachmentAbsPath(uid, cid, String(rawName));
      if (resolved.ok && resolved.kind === "image") imageNames.push(String(rawName));
    }
    const enrichedImages = turnImages.map((img, i) => {
      const name = imageNames[i];
      if (!name) return { ...img };
      const r = chatAttachments.resolveAttachmentAbsPath(uid, cid, name);
      return r.ok ? { ...img, name, absPath: r.absPath } : { ...img };
    });
    const fallback = await applyVisionFallbackIfBlind({
      userId: uid,
      conversationId: cid,
      messageText,
      images: enrichedImages,
      resolveAbilities: async () => {
        const auth = await import("../auth");
        const { entries } = await auth.listEntriesForUser(uid);
        const current = entries && entries[0];
        if (!current || !current.provider || !current.model) return null;
        const res = await auth.listModelsForUser(uid, current.provider);
        const hit = (res.models || []).find((m) => m && m.id === current.model);
        return hit
          ? { providerId: current.provider, modelId: current.model, ...(hit.vision !== undefined ? { vision: hit.vision } : {}) }
          : null;
      },
    });
    if (fallback) {
      messageText = fallback.messageText;
      turnImages = fallback.images as typeof turnImages;
      if (fallback.note) {
        appendProcessItem(processItems, {
          type: "event",
          event: { stream: "attachment", data: { phase: "vision-fallback", note: fallback.note } },
        });
      }
    }
  }
  return { messageText, turnImages };
}

async function modelPreferences(uid: string, input: Launch, turnImages: Launch['turnImages']) {
  const { item, actor, cid, turnAgentSpec, processItems } = input;
  // Unified execution entry — effective thinking strength priority:
  // per-task override (renderer composer) > agent default (agent.json
  // `default_thinking`) > global preference. 'auto' = no override; let
  // the provider default / model decide.
  let turnThinkingLevel: "auto" | "off" | "low" | "high"
    = item.execConfig?.effort
      ?? turnAgentSpec?.default_thinking
      ?? thinkingLevelForRun();
  // 只校验针对当前模型的显式档位选择，并在自动展示兜底之前记录。
  // 全局思考偏好是跨模型默认值，越档时按 provider 默认处理，不拒绝整个回合。
  const explicitThinkingLevel = item.execConfig?.effort
    ?? turnAgentSpec?.default_thinking
    ?? "auto";
  // auto 不主动设置 reasoning_effort。用户未明确选 off 且模型已知支持推理时，
  // 用 low 使思考流可达渲染层；显式 off 保持关闭，未知模型不强行注入参数。
  if (turnThinkingLevel === "auto" && _modelSupportsThinkingByDefault(item)
    && !_targetsDeepSeekOfficialApi(uid, item.execConfig?.provider)) {
    turnThinkingLevel = "low";
  }
  // Creator-bound agents keep their configured model. Other native turns
  // prefer the explicit task choice over the agent default.
  const turnModelOverride = turnAgentSpec?.creator_binding
    ? (turnAgentSpec.default_model ? { ...turnAgentSpec.default_model } : undefined)
    : item.execConfig?.provider && item.execConfig?.model
      ? { provider: item.execConfig.provider, model: item.execConfig.model }
      : turnAgentSpec?.default_model
        ? { ...turnAgentSpec.default_model }
        : undefined;
  // 仅在解析出模型声明档位后校验显式选择。预警与 client.ts 使用同一判定；
  // off 表示不发参数，保持可用。
  const supportedReasoningLevels = explicitThinkingLevel !== "auto"
    ? await _declaredReasoningLevelsFor(uid, turnModelOverride)
    : undefined;
  if (supportedReasoningLevels
    && !validateReasoningEffort({ supported: supportedReasoningLevels, requested: explicitThinkingLevel }).ok) {
    log.warn("explicit thinking level not declared by the effective model", {
      cid: maskId(cid), actor_id: maskId(actor.id), requested: explicitThinkingLevel,
      supported: supportedReasoningLevels,
    });
  }
  // 带图回合的实际模型不支持视觉时，provider 不发送图像内容；保留文件路径供
  // 模型调用 OCR，并向用户说明降级原因。
  if (turnImages.length && turnModelOverride) {
    const { recognizeModelById } = await import("../../model/model_id_recognition");
    const bareModelId = String(turnModelOverride.model).split("/").pop() || String(turnModelOverride.model);
    const recognized = recognizeModelById(bareModelId);
    const visionCapable = recognized?.vision === true
      || (recognized == null && /vision|vl/i.test(bareModelId));
    if (!visionCapable) {
      appendProcessItem(processItems, {
        type: "event",
        event: {
          stream: "attachment",
          data: {
            phase: "vision-degraded",
            note: `当前执行模型 ${turnModelOverride.model} 不支持视觉输入，图片以文件路径交给模型（可用 OCR 读取）`,
          },
        },
      });
    }
  }
  return {
    turnThinkingLevel,
    options: {
      ...(turnThinkingLevel !== "auto" ? { thinkingLevel: turnThinkingLevel } : {}),
      // 显式档位与模型声明一并下发，由 client.ts 在 provider 调用前校验。
      ...(supportedReasoningLevels ? { supportedReasoningLevels } : {}),
      ...(turnModelOverride ? { modelOverride: turnModelOverride } : {}),
    },
  };
}

/** Keep the original host invocation and retained results across a restart.
 * A continuation can only become owed after every dispatch has settled. */
async function completionBindings(uid: string, input: Launch) {
  const { actor, item, cid, sessionId, workingDir, observedBinding, isPersonalRoot } = input;
  const isCommander = actor.kind === 'commander';
  const { runId, continuationClaim, retainedToolResults } = item;
  const parent = (isCommander || isPersonalRoot) && runId;
  const policy = parent && observedBinding.rootTaskId && observedBinding.observedTaskId
    ? (await import('./execution-receipts')).createRunCompletionPolicyCallbacks(uid, {
        cid, runId, sessionId, uiTurnId: item.turnId, sourceMessageId: item.msgId, actorId: actor.id,
        rootTaskId: observedBinding.rootTaskId, observedTaskId: observedBinding.observedTaskId,
        ...(workingDir ? { workingDir } : {}),
      }) : undefined;
  const completionPolicy: ChatOptions['completionPolicy'] = policy && {
    beforeInvocation: policy.beforeInvocation,
    async onCompletion(value) {
      await policy.onCompletion(value);
      const run = await (await import('./run_store')).readRun(uid, cid, runId!);
      const batch = run?.execution_ledger?.policyBatches?.find(b => b.plan.sha256 === value.planHash);
      const owned = run?.execution_ledger?.executions.filter(e => e.policy?.planHash === value.planHash) || [];
      if (batch && owned.length && owned.length === batch.dispatchTargets.length && owned.every(e => e.settlement)
        && batch.chain.length === batch.plan.cluster.calls.length
        && batch.chain.every(t => t.stage === 'returned' && !t.canonical.isError && !t.canonical.execution)) {
        await (await import('./execution-receipts')).prepareRunContinuation(uid, cid, runId!, owned[0].owner.parentInvocation);
      }
    },
  };
  const leases = await import('../p3394_bridge/background-recovery');
  const readDeadline = (id: string, data: unknown) => leases.readOriginalBackgroundProgressLease(uid, sessionId, id, data);
  const options = {
    ...(completionPolicy ? { completionPolicy, toolProgressLease: readDeadline } : {}),
    ...(continuationClaim ? {
      retainedToolResults,
      requiredActiveTurnId: continuationClaim.parent.turnId,
      ...(continuationClaim.policy ? { authorizeInitialLoad: async () =>
        (await import('./execution-receipts')).captureRunContinuationAdmission(uid, cid, runId!, continuationClaim, retainedToolResults!),
      } : {}),
      async validateRetainedToolResults() {
        const prepared = await (await import('./execution-receipts')).prepareRunContinuation(uid, cid, runId!, continuationClaim.parent);
        if (prepared.claim.state !== 'owed' || !isDeepStrictEqual(prepared.retainedToolResults, retainedToolResults)) {
          throw new Error('continuation changed before session load');
        }
      },
    } : {}),
    ...(parent ? {
      async onCanonicalToolResult(receipt: import('../../model/client').CanonicalToolResultReceipt) {
        if (!['dispatch_to', 'hand_off_to'].includes(receipt.invocation.toolName)) return;
        await (await import('./execution-receipts')).retainRunParentResult(uid, cid, runId!, receipt);
      },
    } : {}),
  } satisfies Partial<ChatOptions>;
  return { readDeadline, options };
}

export async function prepareNativeModel(uid: string, input: Launch) {
  const { actor, item, turnAgentSpec, cid, sessionId, workingDir } = input;
  const turnExecutionPolicy = resolveTurnExecutionPolicy(
    actor.kind, item.fromActorId === USER_ID ? item.sourceMessageText : undefined,
  );
  const creatorPolicyPromise = turnAgentSpec?.creator_binding && actor.kind === 'agent'
    ? getAgentDispatchPolicy(uid, actor.id)
    : null;
  const creatorRuntime = creatorPolicyPromise
    ? (await creatorPolicyPromise)?.creator_runtime
    : undefined;
  const creatorExecutionOptions = creatorRuntime
    ? creatorRuntimeExecutionOptions(creatorRuntime)
    : null;
  const { createLifecycleSink } = await import("../execution-records");
  const { getLocalExecMode } = await import("../permissions");
  const { messageText, turnImages } = await prepareImages(uid, input);
  const executionId = `turn-${item.turnId}`;
  const executionLifecycle = createLifecycleSink(uid, {
    ...(actor.kind === 'worker' ? { bindResultOutput: true } : { bindResultMessage: true }),
    executionId,
    kind: "core-agent",
    sessionId,
    conversationId: cid,
    // 执行方是谁就记谁：commander 驱动的 turn 也写入 agentId=commander，
    // 否则右侧「本次运行」的执行方全部落到兜底名。
    ...(actor.id ? { agentId: actor.id } : {}),
    boundary: "real",
    permissionMode: getLocalExecMode(),
  });
  const preferences = await modelPreferences(uid, input, turnImages);
  const completion = await completionBindings(uid, input);
  const options = {
    ...completion.options,
    userId: uid, cid, sessionId, workingDir, message: messageText, executionLifecycle,
    ...(item.frozenPersonalInput ? { isolateConversationAttachments: true } : {}),
    agentName: actor.name || actor.id,
    ...(actor.kind === 'agent' ? { agentId: actor.id } : {}),
    turnId: item.turnId,
    sourceMessageId: item.msgId,
    sourceMessageFromUser: item.fromActorId === USER_ID,
    ...(item.sourceMessageText ? { sourceMessageText: item.sourceMessageText } : {}),
    ...(item.resumeActiveTurn ? { resumeActiveTurn: true } : {}),
    ...turnExecutionPolicy,
    ...(creatorExecutionOptions
      ? {
        toolAccess: creatorExecutionOptions.toolAccess,
        idleTimeout: creatorExecutionOptions.idleTimeout,
        streamIdleTimeout: creatorExecutionOptions.streamIdleTimeout,
      }
      : {}),
    ...(item.nested ? { nested: true } : {}),
    ...(turnImages.length ? { images: turnImages } : {}),
    ...preferences.options,
    // Workflow access modes coordinate leases. Only the runner's closed
    // tool allowlist enforces read-only access for every anonymous attempt.
    ...(actor.kind === 'worker' ? { toolAccess: 'read-only' as const } : {}),
  } satisfies ChatOptions;
  return {
    options, readDeadline: completion.readDeadline, turnThinkingLevel: preferences.turnThinkingLevel,
    nativeExecutionId: actor.kind === 'worker' ? undefined : executionId,
  };
}
