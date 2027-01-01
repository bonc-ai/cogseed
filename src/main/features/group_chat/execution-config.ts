import { safeId } from '../../storage';
import { COMMANDER_ID, USER_ID, RESERVED_IDS } from './state';

/** Validate the per-task execution config (unified execution entry) at the
 *  business boundary. Renderer state is advisory: ids are shape-checked and
 *  unknown values are dropped (not fatal — a stale override must never block
 *  sending; the turn falls back to the default group). An all-empty object
 *  collapses to null so downstream sees a clean undefined.
 *  `model` may travel without `provider` — that's the CLI-agent override
 *  shape (the model id is passed to the external CLI directly); in-process
 *  turns require the full pair and ignore model-only values.
 *  Exported for the unified-execution-entry tests. */
export function _validatedExecutionConfig(raw: unknown): import('./bus').TurnExecutionConfig | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  const provider = _safeExecutionString(r.provider);
  const model = _safeExecutionString(r.model);
  if (provider === null || model === null) return null;
  const effort = r.effort === 'off' || r.effort === 'low' || r.effort === 'high' ? r.effort : undefined;
  if (!model && !effort) return null;
  return {
    ...(provider && model ? { provider, model } : (model ? { model } : {})),
    ...(effort ? { effort } : {}),
  };
}

const MAX_EXECUTION_STRING_LENGTH = 256;
function _safeExecutionString(value: unknown): string | null {
  if (value === undefined) return '';
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > MAX_EXECUTION_STRING_LENGTH || /[\u0000-\u001f\u007f-\u009f]/u.test(trimmed)) {
    return null;
  }
  return trimmed;
}

/**
 * 多 Agent 提交的成员 / 点名名单校验（PRD FR-015/FR-016）。
 *
 * 与单接收者路由同一条业务边界：渲染层状态只是建议，逐个 id 重新核验
 * 「已启用 + 可派发」。任一失效即整条拒绝——绝不静默降级成部分成员执行。
 */
export async function _validateAgentIdList(
  userId: string,
  raw: unknown,
  field: string,
  opts: { preserveCommander?: boolean } = {},
): Promise<string[]> {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) throw new Error(`invalid ${field}`);
  const ids: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string' || !safeId(item)) throw new Error(`invalid ${field}`);
    // 保留 id（协调者 / 用户）不是成员 agent：跨版本载荷里出现时按「非成员」丢弃，
    // 而不是让整条提交失败——协调者由 bus 自身承担，不在 member_agent_ids 语义内。
    if (item === USER_ID || (item === COMMANDER_ID && !opts.preserveCommander)) continue;
    if (!ids.includes(item)) ids.push(item);
  }
  if (ids.length > 20) throw new Error(`${field} too large`);
  const agents = await import('../agents');
  const { isAgentEnabled } = await import('../component_enabled');
  for (const id of ids) {
    if (RESERVED_IDS.has(id)) continue;
    if (!isAgentEnabled(userId, id)) throw new Error(`selected Agent is disabled: ${id}`);
    const agent = await agents.getAgentForChatDispatch(userId, id);
    if (!agent) throw new Error(`selected Agent is unavailable: ${id}`);
  }
  return ids;
}

/** 按来源的模型配置（多 Agent）：key 为来源 id（'internal' 或外接 agent_id）。 */
export function _validatedExecutionConfigMap(raw: unknown): Record<string, import('./bus').TurnExecutionConfig> | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const out: Record<string, import('./bus').TurnExecutionConfig> = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (key !== 'internal' && !safeId(key)) continue;
    const cfg = _validatedExecutionConfig(value);
    if (cfg) out[key] = cfg;
  }
  return Object.keys(out).length ? out : null;
}

export type ExecutionSourceCapability =
  | {
      kind: 'internal';
      models: Array<{ provider: string; model: string; effort: boolean }>;
    }
  | {
      kind: 'external';
      model: boolean;
      effort: boolean;
      effortOff: boolean;
      /** Empty means the external runtime has a declared model channel but
       * exposes no enumerable catalog, so a free-form model id is allowed. */
      models: string[];
    };

/** Validate the complete renderer map against server-owned source identities
 * and their execution capabilities. Any invalid entry rejects the submission;
 * callers must never keep a valid subset of an untrusted map. */
export function _validateExecutionConfigMapForSources(
  raw: unknown,
  capabilities: Record<string, ExecutionSourceCapability>,
): Record<string, import('./bus').TurnExecutionConfig> | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== 'object' || Array.isArray(raw)) throw new Error('invalid execution configs');
  const entries = Object.entries(raw as Record<string, unknown>);
  if (!entries.length) return null;
  const out: Record<string, import('./bus').TurnExecutionConfig> = {};
  for (const [sourceId, value] of entries) {
    const capability = capabilities[sourceId];
    if (!capability) throw new Error(`invalid execution config source: ${sourceId}`);
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      throw new Error(`invalid execution config: ${sourceId}`);
    }
    const record = value as Record<string, unknown>;
    if (Object.keys(record).some((key) => key !== 'provider' && key !== 'model' && key !== 'effort')) {
      throw new Error(`invalid execution config: ${sourceId}`);
    }
    const provider = _safeExecutionString(record.provider);
    const model = _safeExecutionString(record.model);
    const effort = record.effort;
    const normalizedEffort: 'off' | 'low' | 'high' | undefined =
      effort === 'off' || effort === 'low' || effort === 'high' ? effort : undefined;
    if (provider === null || model === null) throw new Error(`invalid execution config: ${sourceId}`);
    if (effort !== undefined && !normalizedEffort) {
      throw new Error(`unsupported effort: ${sourceId}`);
    }
    if (capability.kind === 'internal') {
      if ((provider || model) && (!provider || !model)) {
        throw new Error(`unsupported provider/model: ${sourceId}`);
      }
      const match = provider && model
        ? capability.models.find((entry) => entry.provider === provider && entry.model === model)
        : undefined;
      if (provider && model && !match) throw new Error(`unsupported provider/model: ${sourceId}`);
      if (normalizedEffort && !(match ? match.effort : capability.models.some((entry) => entry.effort))) {
        throw new Error(`unsupported effort: ${sourceId}`);
      }
      if (!model && !normalizedEffort) throw new Error(`invalid execution config: ${sourceId}`);
      out[sourceId] = {
        ...(provider && model ? { provider, model } : {}),
        ...(normalizedEffort ? { effort: normalizedEffort } : {}),
      };
      continue;
    }
    if (provider) throw new Error(`unsupported provider: ${sourceId}`);
    if (model && (!capability.model
      || (capability.models.length > 0 && !capability.models.includes(model)))) {
      throw new Error(`unsupported model: ${sourceId}`);
    }
    if (normalizedEffort && (!capability.effort || (normalizedEffort === 'off' && !capability.effortOff))) {
      throw new Error(`unsupported effort: ${sourceId}`);
    }
    if (!model && !normalizedEffort) throw new Error(`invalid execution config: ${sourceId}`);
    out[sourceId] = { ...(model ? { model } : {}), ...(normalizedEffort ? { effort: normalizedEffort } : {}) };
  }
  return Object.keys(out).length ? out : null;
}

export async function _executionSourceCapabilities(
  userId: string,
  selectedAgentIds: string[],
): Promise<Record<string, ExecutionSourceCapability>> {
  const capabilities: Record<string, ExecutionSourceCapability> = {
    internal: { kind: 'internal', models: [] },
  };
  const auth = await import('../auth');
  const { entries } = await auth.listEntries();
  const modelLists = new Map<string, Awaited<ReturnType<typeof auth.listModels>>['models']>();
  const internalCapability = capabilities.internal as Extract<ExecutionSourceCapability, { kind: 'internal' }>;
  const seenInternal = new Set<string>();
  for (const entry of entries) {
    let models = modelLists.get(entry.provider);
    if (!models) {
      models = (await auth.listModels(entry.provider)).models;
      modelLists.set(entry.provider, models);
    }
    // internal 能力表上报 provider 的完整模型目录，而不只上报条目当前选中的模型：
    // composer 可切换目录内任一模型（含刚加入 catalog、尚未成为条目选中模型的新模型，
    // 如 glm-5.3-flash）。只上报选中模型会让切换后的发送在执行配置校验层被
    // "unsupported provider/model" 拒绝，且错误在渲染层不可见，表现为点击无反应。
    const selectedMeta = models.find((model) => model.id === entry.model);
    const selectedKey = `${entry.provider}\0${entry.model}`;
    if (!seenInternal.has(selectedKey)) {
      internalCapability.models.push({
        provider: entry.provider,
        model: entry.model,
        effort: selectedMeta?.reasoning === true,
      });
      seenInternal.add(selectedKey);
    }
    for (const model of models) {
      const key = `${entry.provider}\0${model.id}`;
      if (seenInternal.has(key)) continue;
      seenInternal.add(key);
      internalCapability.models.push({
        provider: entry.provider,
        model: model.id,
        effort: model.reasoning === true,
      });
    }
  }
  const agents = await import('../agents');
  const localModels = await import('../local_agents/models');
  const gateways = await import('../p3394_bridge/external-gateways');
  for (const id of selectedAgentIds) {
    const agent = await agents.getAgentForChatDispatch(userId, id);
    const runtime = agent?.runtime;
    if (!runtime || (runtime.kind !== 'cli' && runtime.kind !== 'p3394-gateway')) continue;
    const fallback = localModels.execControlFor(runtime.cli);
    const inspected = await gateways.inspectExternalGatewayModels(runtime.cli);
    const inspectedReady = inspected.status === 'ready';
    capabilities[id] = {
      kind: 'external',
      model: runtime.kind === 'p3394-gateway' && !!runtime.model_args
        ? true
        : (inspectedReady ? inspected.modelControllable === true : fallback.model),
      effort: runtime.kind === 'p3394-gateway' && !!runtime.effort_args
        ? true
        : (inspectedReady ? inspected.effortControllable === true : fallback.effort),
      effortOff: fallback.effortOff,
      models: inspectedReady
        ? inspected.models.map((entry) => entry.id)
        : localModels.listModels(runtime.cli as any).map((entry) => entry.id),
    };
  }
  return capabilities;
}

/** Convert the legacy single-source composer override into the same durable
 * per-source shape used by multi-source submissions. A single override is
 * safe only when all selected executors resolve to one configuration source. */
export function _normalizeRunSourceConfigs(
  executionConfig: import('./bus').TurnExecutionConfig | null,
  executionConfigs: Record<string, import('./bus').TurnExecutionConfig> | null,
  selectedAgentIds: string[],
  externalAgentIds: string[],
): Record<string, import('./bus').TurnExecutionConfig> | null {
  if (executionConfigs) {
    return Object.fromEntries(
      Object.entries(executionConfigs).map(([key, value]) => [key, { ...value }]),
    );
  }
  if (!executionConfig) return null;
  const external = new Set(externalAgentIds);
  const sources = new Set(
    selectedAgentIds.length
      ? selectedAgentIds.map((id) => external.has(id) ? id : 'internal')
      : ['internal'],
  );
  if (sources.size !== 1) {
    throw new Error('execution_configs required for multiple sources');
  }
  const [source] = sources;
  return { [source]: { ...executionConfig } };
}
