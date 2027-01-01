import * as personalBot from '../features/personal_bot';
import * as personalBotRules from '../features/personal_bot_rules';
import * as personalBotDelegation from '../features/personal_bot_delegation';
import * as appConfig from '../features/config';
import { backgroundRunAvailable, describeBackgroundCapability } from '../features/background_run';
import type { PersonalDraftHandle } from '../features/chat_attachments';
import { captureSessionAccountGuard } from '../model/core-agent/session-store';
import { workspaceCreationSchema } from '../../shared/workspace-creation-contract';
import { personalBotShellOutputContract } from '../../shared/personal-bot-shell-output-contract';
import { workspaceCheckpointHandlers } from './workspace-checkpoints';
import {
  personalBotDraftCreateContract,
  personalBotDraftUploadContract,
  personalBotThreadContinuationContract,
  personalBotThreadContinuationStatusContract,
  personalBotThreadPageContract,
  personalBotThreadPinContract,
  personalBotThreadSearchContract,
  personalBotThreadStatusContract,
  personalBotThreadTasksContract,
} from '../../shared/personal-bot-thread-contract';
import {
  personalBotCollaborationAvailabilityContract,
  personalBotListBotsContract,
  personalBotPositionSchema,
} from '../../shared/personal-bot-directory-contract';

/**
 * 个人 Bot 工作台的 IPC 表（P0-A1）。
 *
 * 只透传 Agent ID 与打开模式：任务属主、工作区根、文件绝对路径和运行
 * 设备都由主进程按当前 userId 与既有记录解析，渲染层提交不了。
 */
interface PersonalBotContext { userId: string }
type Handler = (payload: Record<string, unknown>, ctx: PersonalBotContext) => Promise<unknown> | unknown;

function workspaceField(payload: Record<string, unknown>, key: string): string {
  const value = payload?.[key];
  if (typeof value !== 'string' || !value.trim()) throw new Error(`invalid ${key}`);
  return value.trim();
}

export function readPersonalDraftHandle(input: unknown): PersonalDraftHandle {
  const { draftCid, bindingToken, assistantId, spaceId } = (input ?? {}) as Record<string, unknown>;
  if (typeof draftCid !== 'string' || typeof bindingToken !== 'string' || typeof assistantId !== 'string'
    || (spaceId !== null && typeof spaceId !== 'string')) {
    throw new Error('invalid personal draft binding');
  }
  return { draftCid, bindingToken, assistantId, spaceId: spaceId as string | null };
}

export const invokeHandlers: Record<string, Handler> = {
  ...workspaceCheckpointHandlers,
  [personalBotThreadPageContract.channel]: async (payload, ctx) => {
    const request = personalBotThreadPageContract.request.safeParse(payload);
    if (!request.success) throw new Error('invalid personal thread request');
    const { assistantId, filter, cursor, limit, conversationId } = request.data;

    const account = captureSessionAccountGuard(ctx.userId);
    const { readPersonalBotThreadPage } = await import('../features/personal_bot_thread');
    account();
    const page = await readPersonalBotThreadPage(ctx.userId, {
      assistantId,
      filter: filter.kind === 'current-space'
        ? { kind: filter.kind, spaceId: filter.spaceId }
        : { kind: filter.kind },
      cursor,
      limit,
      conversationId,
    });
    account();
    return personalBotThreadPageContract.result.parse(page);
  },

  [personalBotThreadPinContract.channel]: async (payload, ctx) => {
    const account = captureSessionAccountGuard(ctx.userId);
    const { pinPersonalBotThreadSubmission } = await import('../features/personal_bot_thread_submission');
    // Host-only account fence: never accepted from IPC JSON. Strip it before
    // the contract so a renderer cannot supply its own fence.
    const { isCurrent: _hostOnly, ...input } = payload;
    const request = personalBotThreadPinContract.request.safeParse(input);
    account();
    // The feature owner keeps target/content/space errors on an envelope miss.
    const result = await pinPersonalBotThreadSubmission(ctx.userId, {
      ...((request.success ? request.data : input) as unknown as Parameters<typeof pinPersonalBotThreadSubmission>[1]),
      isCurrent: () => { account(); return true; },
    });
    account();
    return personalBotThreadPinContract.result.parse(result);
  },

  [personalBotThreadStatusContract.channel]: async (payload, ctx) => {
    const account = captureSessionAccountGuard(ctx.userId);
    const request = personalBotThreadStatusContract.request.safeParse(payload);
    // Preserve the original generic error for a non-string/missing id; an
    // empty or unsafe string still reaches the feature owner and keeps its
    // E_PERSONAL_BOT_THREAD_INVALID_ID business error.
    if (!request.success) throw new Error('invalid request id');
    const { requestId } = request.data;
    const { readPersonalBotThreadStatus } = await import('../features/personal_bot_thread_submission');
    account();
    const result = await readPersonalBotThreadStatus(ctx.userId, requestId);
    account();
    return personalBotThreadStatusContract.result.parse(result);
  },

  [personalBotThreadSearchContract.channel]: async (payload, ctx) => {
    const account = captureSessionAccountGuard(ctx.userId);
    const request = personalBotThreadSearchContract.request.safeParse(payload);
    if (!request.success) throw new Error('invalid personal thread search');
    const { assistantId, query, spaceId } = request.data;
    const { searchPersonalBotThreadMessages } = await import('../features/search');
    account();
    // `spaceId` stays absent for all readable spaces; an explicit null keeps
    // the legacy no-space scope. Do not coalesce the two.
    const result = await searchPersonalBotThreadMessages(ctx.userId, assistantId, query, spaceId);
    account();
    return personalBotThreadSearchContract.result.parse(result);
  },

  [personalBotShellOutputContract.channel]: async (payload, ctx) => {
    const account = captureSessionAccountGuard(ctx.userId);
    const request = personalBotShellOutputContract.request.parse(payload);
    const { readPersonalBotShellOutput } = await import('../features/cogseed_backend/shell-output-replay');
    account();
    const result = await readPersonalBotShellOutput(ctx.userId, request);
    account();
    return personalBotShellOutputContract.result.parse(result);
  },

  [personalBotThreadTasksContract.channel]: async (payload, ctx) => {
    const account = captureSessionAccountGuard(ctx.userId);
    const request = personalBotThreadTasksContract.request.safeParse(payload);
    const { readPersonalBotThreadTasks } = await import('../features/personal_bot_thread_tasks');
    account();
    // The feature owner keeps the authoritative filter/limit/id errors. On an
    // envelope miss, forward the original payload instead of replacing those
    // errors with a generic IPC error.
    const input = (request.success ? request.data : payload) as unknown as Parameters<typeof readPersonalBotThreadTasks>[1];
    const result = await readPersonalBotThreadTasks(ctx.userId, input);
    account();
    return personalBotThreadTasksContract.result.parse(result);
  },

  [personalBotThreadContinuationContract.channel]: async (payload, ctx) => {
    const account = captureSessionAccountGuard(ctx.userId);
    const request = personalBotThreadContinuationContract.request.safeParse(payload);
    const { continuePersonalBotThreadTask } = await import('../features/personal_bot_thread_continuation');
    account();
    // The feature owner returns `action:unavailable` receipts (including
    // invalid_request) and is the authority for task/run/token errors. Forward
    // the original payload on an envelope miss instead of throwing earlier.
    const input = (request.success ? request.data : payload) as unknown as Parameters<typeof continuePersonalBotThreadTask>[1];
    const result = await continuePersonalBotThreadTask(ctx.userId, input);
    account();
    return personalBotThreadContinuationContract.result.parse(result);
  },

  [personalBotThreadContinuationStatusContract.channel]: async (payload, ctx) => {
    const account = captureSessionAccountGuard(ctx.userId);
    const request = personalBotThreadContinuationStatusContract.request.safeParse(payload);
    const { readPersonalBotThreadContinuationReceipt } = await import('../features/personal_bot_thread_continuation');
    account();
    const input = (request.success ? request.data : payload) as unknown as Parameters<typeof readPersonalBotThreadContinuationReceipt>[1];
    const result = await readPersonalBotThreadContinuationReceipt(ctx.userId, input);
    account();
    return personalBotThreadContinuationStatusContract.result.parse(result);
  },

  [personalBotDraftCreateContract.channel]: async (payload, ctx) => {
    const account = captureSessionAccountGuard(ctx.userId);
    const request = personalBotDraftCreateContract.request.safeParse(payload);
    const { createPersonalDraft } = await import('../features/chat_attachments');
    // Keep the original scope error when the envelope is invalid.
    const input = request.success ? request.data : payload as { assistantId?: unknown; spaceId?: unknown };
    const { assistantId, spaceId } = input;
    if (typeof assistantId !== 'string' || (spaceId !== null && typeof spaceId !== 'string')) {
      throw new Error('invalid personal draft scope');
    }
    account();
    const result = await createPersonalDraft(ctx.userId, { assistantId, spaceId: spaceId as string | null });
    return personalBotDraftCreateContract.result.parse(result);
  },

  [personalBotDraftUploadContract.channel]: async (payload, ctx) => {
    const account = captureSessionAccountGuard(ctx.userId);
    const { uploadAttachment } = await import('../features/chat_attachments');
    const request = personalBotDraftUploadContract.request.safeParse(payload);
    const input = (request.success ? request.data : payload) as Record<string, unknown>;
    const handle = readPersonalDraftHandle(input);
    const { name, data } = input;
    if (typeof name !== 'string' || !(data instanceof Uint8Array || data instanceof ArrayBuffer || typeof data === 'string')) {
      throw new Error('invalid personal draft upload');
    }
    const bytes = typeof data === 'string' ? Buffer.from(data, 'base64')
      : data instanceof ArrayBuffer ? new Uint8Array(data) : data;
    account();
    const result = await uploadAttachment(ctx.userId, handle.draftCid, name, bytes, handle);
    return personalBotDraftUploadContract.result.parse(result);
  },

  'personal_bot.open': async (payload, ctx) => personalBot.openPersonalBotConversation(ctx.userId, {
    agentId: payload.agentId,
    mode: payload.mode,
    spaceId: payload.spaceId,
  }),

  [personalBotListBotsContract.channel]: async (payload, ctx) => {
    const account = captureSessionAccountGuard(ctx.userId);
    const request = personalBotListBotsContract.request.safeParse(payload);
    if (!request.success) throw new Error('invalid personal bot list request');
    const bots = await personalBot.listPersonalBotBots(ctx.userId, { includeHidden: true });
    // The hidden set is a second async read; neither result may cross into a
    // newer account. Recheck the original generation after each await.
    account();
    // Additive: the renderer needs the hidden set only to keep a workbench
    // binding readable without re-adding it to the common rail.
    const shelf = await import('../features/personal_bot_shelf');
    const hidden_agent_ids = await shelf.readHiddenPersonalBotShelfIds(ctx.userId);
    account();
    const last_assistant_id = shelf.readLastPersonalBotId(ctx.userId);
    return personalBotListBotsContract.result.parse({ bots, hidden_agent_ids, last_assistant_id });
  },

  'personal_bot.remember_assistant': async (payload, ctx) => {
    const account = captureSessionAccountGuard(ctx.userId);
    const assistantId = workspaceField(payload, 'assistantId');
    if (Object.hasOwn(payload, 'spaceId')) {
      const { assistantId: _id, ...fields } = payload;
      const position = personalBotPositionSchema.parse(fields);
      const { rememberPersonalBotPosition } = await import('../features/personal_bot_workspace');
      account();
      return rememberPersonalBotPosition(ctx.userId, assistantId, position);
    }
    const { rememberLastPersonalBotId } = await import('../features/personal_bot_shelf');
    account();
    rememberLastPersonalBotId(ctx.userId, assistantId);
    return { saved: true };
  },

  'personal_bot.add_to_shelf': async (payload, ctx) => ({
    bot: await personalBot.addPersonalBotToShelf(ctx.userId, payload.agentId,
      payload.requestId === undefined ? undefined : workspaceField(payload, 'requestId')),
  }),

  'personal_bot.workspaces_list': async (payload, ctx) => {
    const assistantId = workspaceField(payload, 'assistantId');
    const account = captureSessionAccountGuard(ctx.userId);
    const { listPersonalBotWorkspaces, restorePersonalBotWorkspace } = await import('../features/personal_bot_workspace');
    account();
    if (payload.restore === true) return restorePersonalBotWorkspace(ctx.userId, assistantId);
    return { spaces: await listPersonalBotWorkspaces(ctx.userId, assistantId) };
  },
  'personal_bot.workspace_skills': async (payload, ctx) => {
    const assistantId = workspaceField(payload, 'assistantId');
    const spaceId = workspaceField(payload, 'spaceId');
    const { listPersonalBotWorkspaceSkills } = await import('../features/personal_bot_workspace');
    return { skills: await listPersonalBotWorkspaceSkills(ctx.userId, assistantId, spaceId) };
  },
  'personal_bot.workspace_create': async (payload, ctx) => {
    const input = workspaceCreationSchema.safeParse(payload);
    if (!input.success) throw new Error('invalid workspace configuration');
    const { createConfiguredWorkspace } = await import('../features/personal_bot_workspace');
    return { space: await createConfiguredWorkspace(ctx.userId, input.data) };
  },
  'personal_bot.workspace_link': async (payload, ctx) => {
    const assistantId = workspaceField(payload, 'assistantId');
    const spaceId = workspaceField(payload, 'spaceId');
    const { linkPersonalBotWorkspace } = await import('../features/personal_bot_workspace');
    return { space: await linkPersonalBotWorkspace(ctx.userId, assistantId, spaceId) };
  },
  'personal_bot.workspace_add_member': async (payload, ctx) => {
    const assistantId = workspaceField(payload, 'assistantId');
    const spaceId = workspaceField(payload, 'spaceId');
    const agentId = workspaceField(payload, 'agentId');
    const { addPersonalBotWorkspaceMember } = await import('../features/personal_bot_workspace');
    return addPersonalBotWorkspaceMember(ctx.userId, assistantId, spaceId, agentId);
  },
  'personal_bot.workspace_create_member': async (payload, ctx) => {
    const assistantId = workspaceField(payload, 'assistantId');
    const spaceId = workspaceField(payload, 'spaceId');
    const agentId = payload?.agentId === undefined ? undefined : workspaceField(payload, 'agentId');
    const name = agentId === undefined ? workspaceField(payload, 'name') : '';
    const { createPersonalBotWorkspaceMember } = await import('../features/personal_bot_workspace');
    const requestId = payload.requestId === undefined ? undefined : workspaceField(payload, 'requestId');
    return createPersonalBotWorkspaceMember(ctx.userId, assistantId, spaceId, name, agentId, requestId);
  },

  // P1-B M1：导航投影（常用）显式隐藏/重新加入。只影响导航，不动定义/
  // enabled/会话/例程/权限；userId 来自宿主，默认助手与原生资格由 feature 校验。
  'personal_bot.set_shelf_visibility': async (payload, ctx) => {
    const hidden = await personalBot.setPersonalBotShelfVisibility(ctx.userId, payload.agentId, payload.hidden);
    return { ok: true, hidden };
  },

  // P1-A 协作可用性：只读宿主事实投影（停用/未连接/无权限/空间外/未知）。
  // userId 只来自宿主 ctx；Renderer 提交的只作为受控定位输入，主进程按当前
  // 账号校验会话归属，已绑定会话的空间不得被 Renderer 替换。
  [personalBotCollaborationAvailabilityContract.channel]: async (payload, ctx) => {
    const request = personalBotCollaborationAvailabilityContract.request.safeParse(payload);
    // Pass provided fields through unchanged so a wrong type is an explicit
    // error instead of a silent drop into a wider global scope. On an envelope
    // miss, forward the original three fields so the feature keeps its
    // existing conversation/space/owner error.
    const raw = payload && typeof payload === 'object' && !Array.isArray(payload)
      ? payload as Record<string, unknown> : {};
    const provided: Record<string, unknown> = {};
    for (const key of ['conversationId', 'spaceId', 'ownerAgentId']) {
      if (Object.prototype.hasOwnProperty.call(raw, key)) provided[key] = raw[key];
    }
    const account = captureSessionAccountGuard(ctx.userId);
    const { listAssistantCollaborationAvailability } = await import('../features/assistant-availability');
    const input = (request.success ? request.data : provided) as unknown as Parameters<typeof listAssistantCollaborationAvailability>[1];
    const result = await listAssistantCollaborationAvailability(ctx.userId, input);
    account();
    return personalBotCollaborationAvailabilityContract.result.parse(result);
  },

  // 规则引用（A5）：正文与版本仍在既有 Recall 资产记录里，这里只存取
  // "这个 Bot 的哪类任务引用了哪一版"，装配时的权限求交在主进程完成。
  'personal_bot.list_rules': async (payload, ctx) => ({
    rules: await personalBotRules.listPersonalBotRules(ctx.userId, payload.agentId),
  }),

  'personal_bot.confirm_rule': async (payload, ctx) => ({
    rule: await personalBotRules.confirmPersonalBotRule(ctx.userId, payload),
  }),

  'personal_bot.revoke_rule': async (payload, ctx) => ({
    revoked: await personalBotRules.revokePersonalBotRule(ctx.userId, payload.agentId, payload.ruleId),
  }),

  // 后台驻留能力（B1）：只回答"关窗口后还会不会继续调度"，不改用户偏好。
  'personal_bot.background': async () => {
    const trayAvailable = backgroundRunAvailable();
    const closeToTrayEnabled = appConfig.getCloseToTrayEnabled();
    return {
      trayAvailable,
      closeToTrayEnabled,
      ...describeBackgroundCapability({
        platform: process.platform,
        trayAvailable,
        closeToTrayEnabled,
      }),
    };
  },

  // 例程派发记录（B2）：界面按例程读触发点与状态；核对只读，不触发派发。
  'personal_bot.routine_runs': async (payload, ctx) => {
    const agentId = typeof payload.agentId === 'string' ? payload.agentId : '';
    const limit = Number.isFinite(Number(payload.limit)) ? Math.max(1, Math.min(200, Math.trunc(Number(payload.limit)))) : 50;
    const routineId = typeof payload.routineId === 'string' ? payload.routineId.trim() : '';
    if (routineId) {
      return personalBot.readPersonalBotRoutineRuns(ctx.userId, routineId, limit);
    }
    // 没有指定例程就没有可读的触发点：账本按 (routineId, plannedAt) 编址。
    void agentId;
    return { routineId: '', runs: [] };
  },

  'personal_bot.reconcile_routine': async (payload, ctx) => {
    const routineId = typeof payload.routineId === 'string' ? payload.routineId.trim() : '';
    if (!routineId) throw new Error('invalid routine id');
    const { reconcilePersonalBotRoutineRuns } = await import('../features/auto_tasks');
    return reconcilePersonalBotRoutineRuns(ctx.userId, routineId);
  },

  // P3394 单次委派（C1）：先绑定再发送；这里只暴露绑定、载荷预检与回执入口。
  // 真正发出仍走既有 bridge 出口，本表不直接发送任何东西。
  'personal_bot.delegation_payload': async (payload) => {
    const candidate = payload && typeof payload.payload === 'object' && payload.payload
      ? payload.payload as Record<string, unknown>
      : {};
    return personalBotDelegation.guardDelegationPayload(candidate);
  },

  'personal_bot.delegate': async (payload, ctx) => personalBotDelegation.sendDelegation(ctx.userId, {
    parentTaskId: String(payload.parentTaskId || ''),
    peerId: String(payload.peerId || ''),
    message: String(payload.message || ''),
    purpose: String(payload.purpose || ''),
    ...(typeof payload.workingDir === 'string' && payload.workingDir ? { workingDir: payload.workingDir } : {}),
  }),

  'personal_bot.bind_delegation': async (payload, ctx) => personalBotDelegation.bindDelegation(ctx.userId, {
    parentTaskId: String(payload.parentTaskId || ''),
    peerId: String(payload.peerId || ''),
    protocolTaskId: String(payload.protocolTaskId || ''),
    purpose: String(payload.purpose || ''),
  }),

  'personal_bot.delegation_receipt': async (payload, ctx) => personalBotDelegation.applyDelegationReceipt(ctx.userId, {
    parentTaskId: String(payload.parentTaskId || ''),
    peerId: String(payload.peerId || ''),
    protocolTaskId: String(payload.protocolTaskId || ''),
    eventId: String(payload.eventId || ''),
    outcome: payload.outcome === 'failed' ? 'failed' : payload.outcome === 'cancelled' ? 'cancelled' : 'delivered',
    ...(typeof payload.errorCode === 'string' && payload.errorCode ? { errorCode: payload.errorCode } : {}),
  }),

  'personal_bot.routines': async (payload, ctx) => ({
    routines: await personalBot.listPersonalBotRoutines(ctx.userId, payload.agentId),
  }),

  // 可委派的对端（只读注册表；未接入时返回空，界面据此说明不可用）。
  'personal_bot.delegation_peers': async () => {
    const { listP3394Peers } = await import('../features/p3394_bridge/app-wiring');
    const peers = (listP3394Peers() || [])
      .filter((peer) => !peer.disabled && peer.agent_id)
      .map((peer) => ({
        agentId: peer.agent_id,
        displayName: peer.display_name || peer.agent_id,
        locality: peer.locality || '',
        capabilities: Array.isArray(peer.capabilities) ? peer.capabilities.slice(0, 12) : [],
      }));
    return { peers };
  },

  // 补跑候选：界面上"补跑"按钮先问有没有可补的点，没有就不给按钮。
  'personal_bot.replay_candidate': async (payload, ctx) => {
    const routineId = typeof payload.routineId === 'string' ? payload.routineId.trim() : '';
    if (!routineId) throw new Error('invalid routine id');
    const { personalBotReplayDecision } = await import('../features/auto_tasks');
    const candidate = await personalBotReplayDecision(ctx.userId, routineId);
    return candidate || { plannedAtUtc: null };
  },

  // 补跑一次漏掉的触发点：仍走同一账本，重复点不会派发第二次。
  'personal_bot.replay_routine': async (payload, ctx) => {
    const routineId = typeof payload.routineId === 'string' ? payload.routineId.trim() : '';
    const plannedAtUtc = typeof payload.plannedAtUtc === 'string' ? payload.plannedAtUtc.trim() : '';
    if (!routineId) throw new Error('invalid routine id');
    const { replayMissedRoutineRun } = await import('../features/auto_tasks');
    const hasIdentity = payload.generation !== undefined || payload.runKey !== undefined;
    if (hasIdentity && (!Number.isSafeInteger(payload.generation) || Number(payload.generation) < 1 || typeof payload.runKey !== 'string' || payload.runKey.length > 512)) throw new Error('invalid replay identity');
    return replayMissedRoutineRun(ctx.userId, routineId, plannedAtUtc, hasIdentity
      ? {generation: Number(payload.generation), runKey: payload.runKey as string} : undefined);
  },

  'personal_bot.binding': async (payload, ctx) => ({
    binding: await personalBot.getPersonalBotBinding(ctx.userId, String(payload.cid || '')),
  }),

  'personal_bot.list_sessions': async (payload, ctx) => {
    const limit = Number.isFinite(Number(payload.limit)) ? Math.max(1, Math.min(100, Math.trunc(Number(payload.limit)))) : 20;
    if (payload.grouped === true) {
      return { groups: await personalBot.listPersonalBotSessionGroups(ctx.userId, payload.agentId, limit) };
    }
    const offset = Number.isSafeInteger(payload.offset) && Number(payload.offset) >= 0 ? Number(payload.offset) : 0;
    return {
      sessions: await personalBot.listPersonalBotSessions(ctx.userId, payload.agentId, limit, payload.spaceId, offset, payload.conversationIds),
    };
  },
};
