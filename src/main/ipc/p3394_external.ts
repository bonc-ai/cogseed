/**
 * IPC handlers for the P3394 external-agent gateway host — the
 * agent-modal 「外接」tab (P3394 way).
 *
 * Channels:
 *  - p3394.external.list   → detected CLIs + managed gateway status
 *  - p3394.external.start  → start the managed P3394 gateway for a CLI
 *  - p3394.external.stop   → stop a managed gateway
 *  - p3394.peers.revoke    → remove a registered node (registry + projection
 *                            + its managed gateway)
 *  - p3394.peers.toggle    → disable/enable a registered node
 *
 * The renderer never spawns gateways directly; all lifecycle goes through
 * features/p3394_bridge/external-gateways.ts.
 */

import { detectAll } from '../features/local_agents/registry.js';
import {
  listExternalGateways, stopExternalGateway, inspectExternalGatewayModels,
} from '../features/p3394_bridge/external-gateways';
import { canonicalClaudeCurrentModel, canonicalClaudeModelId, listModels } from '../features/local_agents/models.js';
import { listP3394Peers, revokeP3394Peer, setP3394PeerEnabled, startRequestedGateway, reconcileAfterP3394Change } from '../features/p3394_bridge/app-wiring';
import {
  listRemoteNodes, addRemoteNode, removeRemoteNode, updateRemoteNode, testRemoteNode, testRemoteNodeById,
} from '../features/p3394_bridge/remote-nodes';
import { listAgents } from '../features/agents';
import { captureSessionAccountGuard } from '../model/core-agent/session-store';
import type { ServiceExecutionGrantReceipt } from '../features/p3394_bridge/service-execution-grants';

type OwnerContext = { userId: string };
function ownerText(input: Record<string, unknown>, field: string, max = 4096): string {
  const value = input[field];
  if (typeof value !== 'string' || !value.trim() || value.length > max || /[\x00-\x1f]/.test(value) && field !== 'publicKey')
    throw new Error('service_owner_input_invalid');
  return value.trim();
}
function grantSelection(input: Record<string, unknown>) {
  return { pinId: ownerText(input, 'pinId', 256), targetBotId: ownerText(input, 'targetBotId', 256),
    capability: ownerText(input, 'capability', 120) as 'workspace.summary.read.v1',
    workspace: ownerText(input, 'workspace'), expiresAt: ownerText(input, 'expiresAt', 128) };
}
function pairingSelection(input: Record<string, unknown>) {
  return { remoteNodeId: ownerText(input, 'remoteNodeId', 256), peerAccountId: ownerText(input, 'peerAccountId', 256),
    peerBotId: ownerText(input, 'peerBotId', 256), applicationId: ownerText(input, 'applicationId', 256),
    publicKey: ownerText(input, 'publicKey', 16384) };
}
function ownerConfirmation(input: Record<string, unknown>) {
  if (input.confirmation !== 'owner-confirmed') throw new Error('service_owner_confirmation_required');
  return { expectedPreviewSnapshot: ownerText(input, 'expectedPreviewSnapshot', 16384), confirmation: 'owner-confirmed' as const };
}
async function ownerOperation(context: OwnerContext, action: (guard: () => void) => Promise<unknown>) {
  try {
    const guard = captureSessionAccountGuard(context.userId);
    guard(); return await action(guard);
  } catch (error) {
    // Main owns authority. Never surface private paths, transport or credentials
    // from an unexpected exception; expected feature refusal codes remain usable.
    const message = error instanceof Error ? error.message : '';
    return { ok: false, error: /^service_[a-z_]+$/.test(message) ? message : 'service_owner_operation_failed' };
  }
}

export const p3394ExternalHandlers = {
  'p3394.external.list': async (args: { force?: boolean }) => {
    const entries = await detectAll({ force: args?.force === true });
    const gateways = listExternalGateways();
    // The canonical catalog exposes one identity per CLI. The selector shows
    // existing bindings read-only; the owning Agent feature enforces uniqueness.
    let bound: Record<string, string[]> = {};
    try {
      const all = await listAgents();
      bound = {};
      for (const agent of all) {
        const rt = agent.runtime as { kind?: string; cli?: string } | undefined;
        if (rt && rt.kind === 'p3394-gateway' && rt.cli) {
          (bound[rt.cli] ??= []).push(agent.name || rt.cli);
        }
      }
    } catch { /* best effort — 标记缺失不阻塞外接 */ }
    // P3：一次往返带回注册表快照（在线状态/能力/端点），「外接」tab 据此
    // 渲染"已接入节点"管理区，不再单独拉 p3394.peers.list。
    return { ok: true, entries, gateways, bound, peers: listP3394Peers(true) };
  },
  'p3394.external.start': async (args: { cli?: unknown; alias?: unknown; binPath?: unknown }) => {
    const cli = typeof args?.cli === 'string' ? args.cli.trim() : '';
    if (!cli) return { ok: false, error: 'p3394_cli_required' };
    const alias = typeof args?.alias === 'string' ? args.alias.trim() : '';
    const binPath = typeof args?.binPath === 'string' ? args.binPath.trim() : undefined;
    const result = await startRequestedGateway({ cli, ...(alias ? { alias } : {}), ...(binPath ? { binPath } : {}) });
    if (result.ok === false) return { ok: false, error: result.error };
    // 用户显式重新外接该 CLI → 解除投影抑制（允许再次自动投影）。
    try {
      const { unsuppressNodeProjection } = await import('../features/p3394_bridge/team-projection');
      unsuppressNodeProjection(cli);
    } catch { /* best effort */ }
    // 同时恢复版本迁移 tombstone 的同 CLI 旧 agent 启用开关：投影层会复用
    // 这个既有 agent，若不恢复，它虽已在线却因 enabled=false 无法出现在
    // 「协作助手 → 已接入的外部智能体」候选里（canAssociateWorkspaceAgent 拒绝）。
    try {
      const { restoreMigrationTombstonedCliAgents } = await import('../features/version_migration');
      const { getActiveUserId } = await import('../features/users');
      const restored = await restoreMigrationTombstonedCliAgents(getActiveUserId(), cli);
      if (restored.length) void reconcileAfterP3394Change({ ok: true });
    } catch { /* best effort */ }
    return { ok: true, gateway: result.value };
  },
  'p3394.external.stop': async (args: { cli?: unknown }) => {
    const cli = typeof args?.cli === 'string' ? args.cli.trim() : '';
    if (!cli) return { ok: false, error: 'p3394_cli_required' };
    const result = await reconcileAfterP3394Change(await stopExternalGateway(cli));
    if (result.ok === false) return { ok: false, error: result.error };
    return { ok: true };
  },
  // ── 模型发现（统一执行入口 · 外接智能体执行控制）──────────────────────
  // 扫描外接智能体 CLI 真实可用的模型（网关 /p3394/models，CodexHost 式
  // "问 CLI 本身"）。渲染层传 agentId（对话 recipient），这里解析其
  // runtime.cli。扫描结果与静态目录合并返回：扫描优先、静态兜底、手输永远
  // 可用（渲染层负责）——三层数据源让"扫描失败"永远只是降级不是失败。
  'p3394.external.listModels': async (args: { agentId?: unknown; refresh?: unknown }) => {
    const agentId = typeof args?.agentId === 'string' ? args.agentId.trim() : '';
    if (!agentId) return { ok: false, error: 'p3394_agent_id_required' };
    let cli = '';
    try {
      const all = await listAgents();
      const agent = all.find((a) => a && a.agent_id === agentId);
      const rt = agent?.runtime as { kind?: string; cli?: string } | undefined;
      if (rt && (rt.kind === 'p3394-gateway' || rt.kind === 'cli') && rt.cli) cli = rt.cli;
    } catch { /* agent 解析失败按未接入处理 */ }
    if (!cli) return { ok: false, error: 'p3394_agent_not_cli' };
    const scanned = await inspectExternalGatewayModels(cli, { refresh: args?.refresh === true });
    let staticModels: Array<{ id: string; label: string; description?: string; default?: boolean }> = [];
    try {
      staticModels = listModels(cli as never) ?? [];
    } catch { /* 静态目录缺失不阻塞 */ }
    // claude 别名规范化：CLI `/model` 披露的是别名（sonnet/opus[1m]…），
    // 客户端模型选择器按公开 id 展示（claude-sonnet-5…）——用户要求清单
    // 与外接智能体（客户端）实际看到的完全一致。已知别名映射到公开 id
    // （与静态目录去重合并）；客户端目录没有的路由别名（default/best/
    // opusplan）剔除——跟随默认由「跟随 CLI」行承担，其余手输仍可用。
    // CLI 自报当前模型（如 "Sonnet 5"）同样规范化，无法唯一映射保持原值。
    let normalized = scanned;
    if (cli === 'claude' && scanned && Array.isArray(scanned.models)) {
      normalized = {
        ...scanned,
        models: scanned.models
          .map((m) => ({ ...m, id: canonicalClaudeModelId(String(m?.id ?? '')) ?? '' }))
          .filter((m) => m.id),
        ...(scanned.current != null
          ? { current: canonicalClaudeCurrentModel(scanned.current) ?? scanned.current }
          : {}),
      };
    }
    return {
      ok: true,
      cli,
      scanned: normalized,
      staticModels,
    };
  },
  // ── 统一注册表管理（已注册节点）────────────────────────────────────
  // 注：不再提供独立的 p3394.peers.list —— 注册表快照已随
  // p3394.external.list 一次往返带回（peers 字段），渲染端只消费那一个
  // 通道，避免双通道两套缓存。
  'p3394.peers.revoke': async (args: { agentId?: unknown }) => {
    const agentId = typeof args?.agentId === 'string' ? args.agentId.trim() : '';
    if (!agentId) return { ok: false, error: 'p3394_peer_id_required' };
    return reconcileAfterP3394Change(await revokeP3394Peer(agentId));
  },
  'p3394.peers.toggle': async (args: { agentId?: unknown; disabled?: unknown }) => {
    const agentId = typeof args?.agentId === 'string' ? args.agentId.trim() : '';
    if (!agentId) return { ok: false, error: 'p3394_peer_id_required' };
    return setP3394PeerEnabled(agentId, args?.disabled === true);
  },

  // 第二期 Dashboard：远端节点配置管理（token 只落机器私有文件，视图打码）
  'p3394.remote.list': async () => listRemoteNodes(),
  'p3394.remote.add': async (args: { label?: unknown; endpoint?: unknown; token?: unknown; expected_identity?: unknown }) =>
    reconcileAfterP3394Change(addRemoteNode(args ?? {})),
  // 编辑远端节点：label/身份/endpoint/token 任意子集；未传 token 保留原值；
  // endpoint 变更做去重校验。
  'p3394.remote.update': async (args: { id?: unknown; label?: unknown; endpoint?: unknown; token?: unknown; expected_identity?: unknown; enabled?: unknown }) =>
    reconcileAfterP3394Change(updateRemoteNode(args?.id, args ?? {})),
  // 移除远端节点 = 删配置 + 撤销花名册注册（同一 agent_id），否则节点
  // 下次 hello 又会重新出现，用户视角"删不掉"。
  'p3394.remote.remove': async (args: { id?: unknown }) => {
    const removed = removeRemoteNode(args?.id);
    if (removed.ok && removed.expected_identity) {
      try { await revokeP3394Peer(removed.expected_identity); } catch { /* best effort */ }
    }
    return reconcileAfterP3394Change(removed.ok ? { ok: true } : removed);
  },
  'p3394.remote.test': async (args: { id?: unknown; endpoint?: unknown; token?: unknown; expected_identity?: unknown }) =>
    (typeof args?.id === 'string' && args.id
      ? testRemoteNodeById(args.id)
      : testRemoteNode(args ?? {})),

  // Existing invoke table is the allow-list; no extra preload API or model tool.
  // User identity and lifecycle guard come only from the trusted IPC context.
  'p3394.remote.service.options': async (_args: unknown, ctx: OwnerContext) => ownerOperation(ctx, async guard => {
    const feature = await import('../features/a2a/service-approval'); guard();
    return { ok: true, options: await feature.getServiceOwnerOptions(ctx.userId, guard) };
  }),
  'p3394.remote.service.preview': async (args: Record<string, unknown>, ctx: OwnerContext) => ownerOperation(ctx, async guard => {
    const selection = grantSelection(args || {});
    const feature = await import('../features/p3394_bridge/service-execution-grants'); guard();
    return { ok: true, preview: await feature.previewServiceExecutionGrant(ctx.userId, selection, guard) };
  }),
  'p3394.remote.service.confirm': async (args: Record<string, unknown>, ctx: OwnerContext) => ownerOperation(ctx, async guard => {
    const selection = { ...grantSelection(args || {}), ...ownerConfirmation(args || {}) };
    const feature = await import('../features/p3394_bridge/service-execution-grants'); guard();
    const view = await feature.confirmServiceExecutionGrant(ctx.userId, selection, guard); guard();
    return { ok: true, receipt: view.receipt, grant: { id: view.receipt.grant.id, scopeDigest: view.receipt.grant.scopeDigest,
      targetBotId: view.receipt.grant.targetBotId, expiresAt: view.receipt.grant.expiresAt } };
  }),
  'p3394.remote.service.pairPreview': async (args: Record<string, unknown>, ctx: OwnerContext) => ownerOperation(ctx, async guard => {
    const selection = pairingSelection(args || {});
    const feature = await import('../features/a2a/service-approval'); guard();
    return { ok: true, preview: await feature.previewServicePeerPairing(ctx.userId, selection, guard) };
  }),
  'p3394.remote.service.pairConfirm': async (args: Record<string, unknown>, ctx: OwnerContext) => ownerOperation(ctx, async guard => {
    const selection = { ...pairingSelection(args || {}), ...ownerConfirmation(args || {}) };
    const feature = await import('../features/a2a/service-approval'); guard();
    const paired = await feature.confirmServicePeerPairing(ctx.userId, selection, guard); guard();
    return { ok: true, nodeId: paired.nodeId, publicAgentId: paired.publicAgentId, pinId: paired.pin.id };
  }),
  'p3394.remote.service.importReceipt': async (args: Record<string, unknown>, ctx: OwnerContext) => ownerOperation(ctx, async guard => {
    const pinId = ownerText(args || {}, 'pinId', 256);
    if (!args?.receipt || typeof args.receipt !== 'object' || Array.isArray(args.receipt)
      || JSON.stringify(args.receipt).length > 32768) throw new Error('service_owner_input_invalid');
    const feature = await import('../features/a2a/service-approval'); guard();
    const result = await feature.importServiceOwnerReceipt(ctx.userId, { pinId, receipt: args.receipt as ServiceExecutionGrantReceipt }, guard); guard();
    return { ok: true, ...result };
  }),
};
