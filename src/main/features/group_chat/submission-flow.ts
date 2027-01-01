import { groupProfile, isMainBotConversationId, mainBotRoster } from '../main_bot';
/**
 * Submission pipeline moved out of the group-chat facade.
 *
 * Owns payload-specific admission, route planning, claim preparation,
 * persistence and final receipt after the entry layer has called it.
 * Public facade functions stay in index.ts as a thin entry.
 */
import { taskLearningMetadata, normalizeTaskLearningDenyRefs } from '../cogseed_backend/types';
import type { TaskLearningDenyRef } from '../cognition/task-learning-boundary';
import * as path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { conversationLayout, conversationMessageReadFile } from '../../util/project-layout';
import { responderInstruction } from './temporary-responder';
import { assertInviteDecisionCurrent, inviteNoticeStatus, resolveCollaborationInvite } from './personal-collaboration-invite';
import { captureInviteResources, INVALID_BATCH, prepareComposerBatch, type ComposerReference } from './composer-references';
import { readJsonl, nowIso, safeId } from '../../storage';
import { createLogger } from '../../logger';
import type { P3394Envelope } from '../p3394_bridge/envelope';
import { t } from '../../i18n';
import { logErrorRef, maskId } from '../../util/log-redact';
import { isOriginalFormWaiting, sameFormValues } from './form-continuation';
import { fileEditLock } from '../../util/locks';
import { createReadInputProof } from '../../util/read-input-proof';
import { COMMANDER_ID, USER_ID, RESERVED_IDS, readMembers, readState, seedReservedActors, addMember, admitInviteMembers, inviteRosterStamp } from './state';
import { isPlaceholderTitle } from './conv_title';
import { enqueue, classifyRecipientRuntimes } from './bus';
import { detectSequentialIntent, shouldDeferToCommanderForOrder } from './member_scope';
import { groupRouteScope, selectDurableGroupRoute } from './submission-route';
import {
  freezeSubmissionRoute, refineSubmissionRouteDecision, submissionRouteDecisionMatches,
} from './submission-decision';
import type { PlannedDependencyStep } from './dependency-plan';
import { admitSubmissionDependencies, requestsDependencyPlan } from './dependency-admission';
import { parseConversationSpaceMove, type ConversationSpaceMove } from './conversation-space-change';
import type { ChatUseSelection, ChatMessageReference, GroupMessage } from './visibility';
import { _rollbackTombstones, _ensureWritableConversationMessageFile, _tombstoneMessagesEverywhere, _resetConversationModelSessions, _retitleAfterFirstUserMessageEdit } from './message-revisions';
import { _validateAgentIdList, _validateExecutionConfigMapForSources, _executionSourceCapabilities } from './execution-config';
import { admitSubmission } from './submit-admission';
import {
  type SubmitClaim,
  _submitPersistenceHooksForTest,
  _loadClaimedMessage,
  _submitConversationLockFile,
  _stableSubmitId,
  _readSubmitClaimStrict,
  _readSubmitClaimForSubmit,
  _recoverPersistedSubmit,
  enqueueInviteNotice, readInviteDeliveryEvidence, recoverInviteSubmit,
} from './submit-claims';

const log = createLogger('group_chat.facade');

export interface SendInput {
  /** Host-only metadata for a forwarded assistant reply. */
  forwarded_from?: GroupMessage['forwarded_from'];
  exclude_from_learning?: boolean;
  /** Host-only routine authority. IPC deliberately does not forward these. */
  isCurrent?: () => boolean;
  /** Original personal-thread confirmation owner supplied only by Main. */
  personalThreadContinuation?: true;
  groupFormTaskOwner?: import('../cogseed_backend/group-chat-task-bridge').GroupChatFormTaskOwner;
  routineSubmission?: import('../personal_bot_routine_dispatch').RoutineSubmission;
  userId: string;
  cid: string;
  text: string;
  model_text?: string;
  attachments?: string[];
  use_selections?: ChatUseSelection[];
  references?: Array<{ source_cid: string; source_msg_id: string }>;
  composer_references?: ComposerReference[];
  recall_projection_card?: { projectionId: string; authorization?: string; presentation?: 'sidecar' };
  /** Explicit projection receipt ownership on the final user-visible turn message. */
  projection_receipt?: { projectionId: string; authorization: string };
  kstar_review_card?: { kind: 'kstar_review_card'; episodeId: string; reviewId: string; expectedResult?: string; actualResult?: string };
  asset_change_approval_card?: { kind: 'asset_change_approval'; proposalId: string; assetId: string; assetTitle: string; baselineVersion: string; diff: { before: string; after: string; fields: string[] }; reason: string; actions: Array<'confirm' | 'defer' | 'reject'> };
  recipient_agent_id?: string;
  recipient_origin?: 'user_selection' | 'cli_fallback' | 'active_floor';
  /** Per-task execution config from the unified execution entry (composer
   *  recipient/model pick). Validated here; empty objects are dropped so
   *  downstream sees a clean undefined. */
  execution_config?: import('./bus').TurnExecutionConfig;
  /** 提交幂等键（PRD EC-07）：同一次提交意图的重复发送携带同一个 id。
   *  第一个请求被接受后，重复请求直接返回原消息，不再新建一次运行。 */
  submit_request_id?: string;
  /** 多 Agent：会话成员快照（有序）。成员表示本次协作的可选范围，不等于本条都
   *  启动（FR-017）；缺省/空＝默认由 CogSeed 接收。 */
  member_agent_ids?: string[];
  /** 多 Agent：正文 `@` 点名的执行对象。非空时本条只派发给这些成员。 */
  mention_agent_ids?: string[];
  semantic_route?: boolean;
  /** 多 Agent：按来源的模型配置（'internal' 共享来源，或外接实例 agent_id）。
   *  多来源时取代单套 execution_config，避免内部连接/模型串到外接实例（FR-007）。 */
  execution_configs?: Record<string, import('./bus').TurnExecutionConfig>;
  /** P3394 信封（翻译官模式）：渠道入站消息投影出的统一信封，随消息贯穿派发；
   * 不传时行为与既往完全一致。 */
  p3394_envelope?: P3394Envelope;
}

/** Concurrent duplicates of one account/group/request/payload share a single
 * group routing decision. The temporary promise is kept only while at least
 * one submission that acquired it is still in flight. */
const sharedGroupRouteSelections = new Map<string, { holders: number; selection?: Promise<string[]> }>();

function submissionRouteKey(submission: {
  userId: string; cid: string; submitRequestId: string; payloadHash: string;
}): string {
  return JSON.stringify([submission.userId, submission.cid, submission.submitRequestId, submission.payloadHash]);
}

function holdSubmissionRoute(key: string) {
  const entry = sharedGroupRouteSelections.get(key) ?? { holders: 0 };
  entry.holders++;
  sharedGroupRouteSelections.set(key, entry);
  return () => {
    if (--entry.holders === 0) sharedGroupRouteSelections.delete(key);
  };
}

function shareGroupRouteSelection(key: string, decide: () => Promise<string[]>): Promise<string[]> {
  const entry = sharedGroupRouteSelections.get(key);
  if (!entry) return decide();
  return entry.selection ??= decide();
}

type ValidatedUserRoute = NonNullable<Parameters<typeof enqueue>[0]['userRoute']>;

/** Validate the structured composer route at the business boundary. Renderer
 * state is advisory: Agent availability, enabled state, and CLI capability are
 * all re-read here before a route can bypass Wake Gate. */
async function _validateUserRoute(
  userId: string,
  cid: string,
  agentId: unknown,
  origin: unknown,
): Promise<ValidatedUserRoute | null> {
  if (agentId === undefined && origin === undefined) return null;
  if (typeof agentId !== 'string' || !safeId(agentId)
      || (origin !== 'user_selection' && origin !== 'cli_fallback' && origin !== 'active_floor')) {
    throw new Error('invalid recipient route');
  }
  if (agentId === COMMANDER_ID) {
    if (origin !== 'user_selection') throw new Error('invalid recipient route');
    return { agentId, origin };
  }
  if (origin === 'active_floor') {
    const activeRecipient = (await readState(userId, cid)).active_recipient;
    if (activeRecipient !== agentId) throw new Error('invalid active floor route');
  }
  const agents = await import('../agents');
  const { isAgentEnabled } = await import('../component_enabled');
  if (!isAgentEnabled(userId, agentId)) throw new Error('selected Agent is disabled');
  const agent = await agents.getAgentForChatDispatch(userId, agentId);
  if (!agent) throw new Error('selected Agent is unavailable');
  if (origin === 'cli_fallback') {
    // A fallback route is only valid for a local CLI Agent and only while the
    // API model is unavailable. This prevents a forged renderer payload from
    // silently bypassing normal model selection or Wake approval.
    const runtime = agent.runtime;
    if (!runtime || (runtime.kind !== 'cli' && runtime.kind !== 'p3394-gateway')) {
      throw new Error('invalid CLI fallback recipient');
    }
    const cli = runtime.cli;
    const { hasConfiguredModelForUser } = await import('../auth');
    if (hasConfiguredModelForUser(userId).configured) throw new Error('CLI fallback is not active');
    const { detectAll } = await import('../local_agents/registry');
    const entries = await detectAll();
    const entry = entries.find((item) => item.type === cli);
    if (!entry?.available) throw new Error('selected local Agent is unavailable');
  }
  return { agentId, origin };
}

/** 任务引用（@ 产物）源消息定位：在源会话消息里找持有该文件（附件或 produced）的最新一条。 */
async function _resolveTaskArtifactSourceMessage(
  userId: string,
  sourceCid: string,
  fileName: string,
): Promise<{ source_msg_id: string; source_ts: string; source_text: string } | null> {
  if (!safeId(sourceCid) || !fileName) return null;
  try {
    const rows = await readJsonl<{ id?: string; ts?: string; text?: string; attachments?: unknown; produced?: unknown }>(
      conversationMessageReadFile(userId, sourceCid),
      100_000,
    );
    const base = fileName.toLowerCase();
    for (let i = rows.length - 1; i >= 0; i--) {
      const m = rows[i];
      if (!m || typeof m.id !== 'string' || !m.id) continue;
      const attNames: string[] = Array.isArray(m.attachments)
        ? m.attachments.map((a: any) => (typeof a === 'string' ? a : (a && a.name) || ''))
        : [];
      const producedNames: string[] = Array.isArray(m.produced)
        ? m.produced.map((p: any) => {
            // produced 可能是字符串全路径（AI 产出文件落盘时写入）或 {path} 对象
            if (typeof p === 'string') return path.basename(p);
            if (p && typeof p.path === 'string') return path.basename(p.path);
            return '';
          })
        : [];
      if ([...attNames, ...producedNames].some((n) => n && n.toLowerCase() === base)) {
        return {
          source_msg_id: m.id,
          source_ts: typeof m.ts === 'string' ? m.ts : '',
          source_text: typeof m.text === 'string' ? m.text : '',
        };
      }
    }
  } catch (err) {
    log.warn('resolve task artifact source message failed', { sourceCid, error: logErrorRef(err) });
  }
  return null;
}

/**
 * 空间任务引用合并（标准 composer @ 产物/资产 → task_references）：
 *   - 产物 → references（LLM 可读文件，经跨任务引用解析走源消息）；
 *   - 资产 → 模型上下文块（不污染用户可见文本）。
 * 所有发送路径（conversations.sendStream / groupChat.send IPC）都汇聚到
 * groupChat.send()，合并必须放在这里才能让 @ 引用真正随消息发给模型。
 */
async function _mergeTaskReferences(
  userId: string,
  cid: string,
  text: string,
  refs: SendInput['references'],
  incomingModelText: string | undefined,
): Promise<{ refs: SendInput['references']; modelText: string | undefined; assetRefs: Array<{ name: string; asset_type?: string }> }> {
  let modelText = incomingModelText;
  let mergedRefs = Array.isArray(refs) ? refs : [];
  let spaceAssetRefs: Array<{ name: string; asset_type?: string }> = [];
  try {
    const chats = await import('../chats');
    const conv = await chats.getConversation(userId, cid);
    const taskRefs = conv?.task_references || [];
    const artifactRefs = taskRefs.filter((r) => r.kind === 'artifact');
    const assetRefs = taskRefs.filter((r) => r.kind === 'asset');
    if (artifactRefs.length) {
      // 产物引用需指向「持有该附件的源消息」才能过跨任务引用解析（_resolveMessageReferences
      // 要求合法 source_msg_id + 非空源文本）。逐条在源会话里定位持有该文件的最新消息。
      const resolved: Array<{
        source_cid: string; source_title: string; source_msg_id: string; source_ts: string;
        text: string; file_name: string;
      }> = [];
      for (const r of artifactRefs.slice(0, 20)) {
        const src = await _resolveTaskArtifactSourceMessage(userId, r.source_cid, r.file_name);
        if (!src) continue;
        resolved.push({
          source_cid: r.source_cid || '',
          source_title: r.source_title || r.name || '空间任务引用',
          source_msg_id: src.source_msg_id,
          source_ts: r.source_ts || src.source_ts || (conv && (conv.updated_at || conv.created_at)) || new Date().toISOString(),
          text: src.source_text,
          file_name: r.file_name || '',
        });
      }
      if (resolved.length) {
        mergedRefs = [
          ...mergedRefs,
          ...resolved.map((r) => ({
            source_cid: r.source_cid,
            source_title: r.source_title,
            source_msg_id: r.source_msg_id,
            from_actor: 'space_task',
            from_name: '空间任务引用',
            source_ts: r.source_ts,
            text: r.text,
            ...(r.file_name ? { attachments: [{ name: r.file_name }] } : {}),
          })),
        ];
      }
    }
    if (assetRefs.length) {
      const block = assetRefs
        .map((r) => `- ${r.name}（${r.asset_type || '空间资产'}）${r.summary ? `：${r.summary}` : ''}`)
        .join('\n');
      if (block) {
        const suffix = `\n\n【本任务引用的空间资产】\n${block}`;
        modelText = modelText && modelText.trim() ? `${modelText}${suffix}` : `${text}${suffix}`;
      }
      // 资产引用可见反馈：随 user 消息落 space_asset_refs，UI 气泡显示 chips
      spaceAssetRefs = assetRefs.map((r) => ({ name: r.name, ...(r.asset_type ? { asset_type: r.asset_type } : {}) }));
    }
  } catch (err) {
    log.warn('task references merge failed', { cid, error: logErrorRef(err) });
  }
  return { refs: mergedRefs, modelText, assetRefs: spaceAssetRefs };
}

async function _resolveMessageReferences(
  userId: string,
  requested: SendInput['references'],
  explicitOnly = false,
): Promise<ChatMessageReference[]> {
  const inputs = Array.isArray(requested) ? requested.slice(0, 20) : [];
  if (!inputs.length) return [];
  const chats = await import('../chats');
  const attachmentsFeature = await import('../chat_attachments');
  const rowsByCid = new Map<string, GroupMessage[]>();
  const titleByCid = new Map<string, string>();
  const namesByCid = new Map<string, Map<string, string>>();
  const out: ChatMessageReference[] = [];
  const seen = new Set<string>();
  let remainingChars = 40_000;
  let remainingFiles = 40;

  const loadSource = async (sourceCid: string): Promise<GroupMessage[]> => {
    if (rowsByCid.has(sourceCid)) return rowsByCid.get(sourceCid) || [];
    const conv = await chats.getConversation(userId, sourceCid);
    if (!conv) {
      rowsByCid.set(sourceCid, []);
      return [];
    }
    const rows = await readJsonl<GroupMessage>(conversationMessageReadFile(userId, sourceCid), 100_000);
    rowsByCid.set(sourceCid, rows);
    titleByCid.set(sourceCid, conv.title || sourceCid);
    try {
      const members = await readMembers(userId, sourceCid);
      namesByCid.set(sourceCid, new Map(members.actors.map((actor) => [actor.id, actor.name || actor.id])));
    } catch { namesByCid.set(sourceCid, new Map()); }
    return rows;
  };

  const attachmentNames = (
    stored: ChatMessageReference['attachments'] | undefined,
    source: GroupMessage | undefined,
  ): string[] => {
    const fromSnapshot = Array.isArray(stored)
      ? stored.map((item) => typeof item === 'string' ? item : item?.name)
      : [];
    const fromSource = Array.isArray(source?.attachments) ? source.attachments : [];
    return Array.from(new Set([...fromSnapshot, ...fromSource]
      .filter((name): name is string => typeof name === 'string' && !!name.trim())));
  };

  const pushReference = async (
    ref: ChatMessageReference,
    authoritativeSource?: GroupMessage,
  ): Promise<void> => {
    if (out.length >= 20 || remainingChars <= 0) return;
    const sourceCid = ref.source_cid;
    const sourceMsgId = ref.source_msg_id;
    if (!safeId(sourceCid) || !safeId(sourceMsgId)) return;
    const identity = `${sourceCid}:${sourceMsgId}`;
    if (seen.has(identity)) return;
    seen.add(identity);

    const text = String(ref.text || authoritativeSource?.text || '')
      .slice(0, Math.min(12_000, remainingChars));
    const resolvedAttachments: NonNullable<ChatMessageReference['attachments']> = [];
    for (const name of attachmentNames(ref.attachments, authoritativeSource)) {
      if (remainingFiles <= 0) break;
      const resolved = attachmentsFeature.resolveAttachmentAbsPath(userId, sourceCid, name);
      resolvedAttachments.push({
        name,
        ...(resolved.ok ? { kind: resolved.kind } : {}),
      });
      remainingFiles -= 1;
    }
    const produced = (Array.isArray(ref.produced) ? ref.produced : authoritativeSource?.produced || [])
      .slice(0, Math.max(0, remainingFiles));
    remainingFiles -= produced.length;
    if (!text.trim() && !resolvedAttachments.length && !produced.length) return;
    remainingChars -= text.length;
    const { attachments: _storedAttachments, produced: _storedProduced, ...base } = ref;
    out.push({
      ...base,
      text,
      ...(resolvedAttachments.length ? { attachments: resolvedAttachments } : {}),
      ...(produced.length ? { produced } : {}),
    });
  };

  for (const item of inputs) {
    if (out.length >= 20 || remainingChars <= 0) break;
    const sourceCid = typeof item?.source_cid === 'string' ? item.source_cid : '';
    const sourceMsgId = typeof item?.source_msg_id === 'string' ? item.source_msg_id : '';
    if (!safeId(sourceCid) || !safeId(sourceMsgId)) continue;
    const source = (await loadSource(sourceCid)).find((msg) => msg.id === sourceMsgId);
    if (!source || source.deleted_at || source.dispatch || !source.text?.trim()) continue;
    // The renderer localizes the reserved user/commander labels. Persist only
    // real member display names here so snapshots stay locale-independent.
    const fromName = source.from === USER_ID
      ? ''
      : namesByCid.get(sourceCid)?.get(source.from);
    await pushReference({
      source_cid: sourceCid,
      source_title: titleByCid.get(sourceCid) || sourceCid,
      source_msg_id: sourceMsgId,
      from_actor: source.from,
      ...(fromName ? { from_name: fromName } : {}),
      source_ts: source.ts,
      text: source.text,
    }, explicitOnly ? undefined : source);
    if (explicitOnly) continue;

    // A referenced message may itself contain a flat reference bundle.
    // Expand that bundle one level into the destination, rehydrate any
    // attachment locators from their original conversations, and dedupe by
    // source cid/message id. Since every newly-written bundle is already
    // flat, one expansion level also prevents cycles and recursive growth.
    for (const nested of source.references || []) {
      if (out.length >= 20 || remainingChars <= 0) break;
      if (!safeId(nested.source_cid) || !safeId(nested.source_msg_id)) continue;
      const nestedSource = (await loadSource(nested.source_cid))
        .find((msg) => msg.id === nested.source_msg_id && !msg.deleted_at && !msg.dispatch);
      await pushReference(nested, nestedSource);
    }
  }
  return out;
}

/** 提交被接受时建立协作运行（设计 §4.1）：成员/点名/配置在此冻结。 */
async function _startRunForSubmit(params: {
  collaborationInvite?: import('./run_store').CollaborationInviteOrigin;
  inviteUnavailable?: boolean;
  taskLearningDenyRefs?: TaskLearningDenyRef[];
  routineSubmission?: import('./run_store').RoutineSubmissionOrigin;
  personalBotOwnerId?: string;
  personalBotRoot?: boolean;
  directDelivery?: boolean;
  userId: string;
  cid: string;
  text: string;
  memberIds: string[];
  mentionIds: string[];
  externalIds: string[];
  executionConfigs: Record<string, import('./bus').TurnExecutionConfig> | null;
  attachments: string[];
  references: ChatMessageReference[];
  requiresSequential: boolean;
  dependencySteps?: PlannedDependencyStep[];
  runId?: string;
}): Promise<string | null> {
  const { createRun } = await import('./run_store');
  const { primeScopeAgentNames } = await import('./bus');
  try {
    const agents = await import('../agents');
    // A personal root never renders a global member scope. Prime only the
    // names in a direct recipient's bounded scope, using the submitting uid.
    const list = params.personalBotRoot
      ? params.directDelivery
        ? (await Promise.all(params.memberIds.map(id => agents.getAgentForChatDispatch(params.userId, id))))
          .filter((agent): agent is import('../agents').Agent => !!agent)
        : []
      : await agents.listAgents().catch(() => []);
    primeScopeAgentNames((list || []).map((a: { agent_id: string; name?: string }) => ({
      agent_id: a.agent_id,
      name: a.name,
    })));
  } catch {
    /* 显示名拿不到时范围块回落 id，不影响功能 */
  }
  const attachmentDescriptors = (() => {
    if (!params.attachments.length) return [];
    try {
      const all = require('../chat_attachments') as typeof import('../chat_attachments');
      const byName = new Map(all.listAttachments(params.userId, params.cid).map((item) => [item.name, item]));
      return params.attachments.map((id) => {
        const info = byName.get(id);
        return info ? { id, ...info } : { id, name: id };
      });
    } catch {
      return params.attachments.map((id) => ({ id, name: id }));
    }
  })();
  const record = await createRun({
    ...(params.collaborationInvite ? { collaborationInvite: params.collaborationInvite, inviteUnavailable: params.inviteUnavailable } : {}),
    ...(params.taskLearningDenyRefs ? {taskLearningDenyRefs:params.taskLearningDenyRefs} : {}),
    ...(params.routineSubmission ? {routineSubmission:params.routineSubmission} : {}),
    ...(params.personalBotOwnerId ? { personalBotOwnerId: params.personalBotOwnerId } : {}),
    ...(params.personalBotRoot ? { personalBotRoot: true } : {}),
    ...(params.directDelivery ? { directDelivery: true } : {}),
    uid: params.userId,
    cid: params.cid,
    ...(params.runId ? { runId: params.runId } : {}),
    submittedText: params.text,
    memberAgentIds: params.memberIds,
    mentionAgentIds: params.mentionIds,
    externalAgentIds: params.externalIds,
    ...(params.executionConfigs ? { sourceConfigs: params.executionConfigs } : {}),
    attachmentIds: params.attachments,
    attachmentDescriptors,
    references: params.references,
    requiresSequential: params.requiresSequential,
    dependencySteps: params.dependencySteps,
  });
  return record ? record.run_id : null;
}

async function _admitPersonalSelection(
  userId: string, cid: string,
  selection: import('../personal_bot_collaboration').PersonalBotCollaboration,
  enroll: boolean,
  assertInviteScope?: () => void,
  inviteRosterBefore?: string,
): Promise<void> {
  const account = (await import('../../model/core-agent/session-store')).captureSessionAccountGuard(userId);
  const policy = await import('../personal_bot_collaboration');
  const { capturePersonalBotConversationScopeProof } = await import('../chats');
  const inputs = capturePersonalBotConversationScopeProof(userId, cid, selection.ownerId);
  const membersFile = conversationLayout(userId, cid).membersFile;
  // Membership is this fresh selection's output. Scope uses the same selected
  // CID semantic authority proof as strict access; each roster write retains
  // its own pre-write byte fence against concurrent removal/replacement.
  const proof = { ...inputs, file(file: string) { if (file !== membersFile) inputs.file(file); } };
  const current = await policy.resolvePersonalBotCollaboration(userId, cid, selection.ownerId,
    selection.memberIds, selection.requiredIds, proof);
  if (!current || JSON.stringify(current) !== JSON.stringify(selection)) throw new Error('personal collaboration selection changed');
  const authority = () => { account(); assertInviteScope?.(); inputs.assertCurrent(); return true; };
  authority();
  if (enroll) {
    const actors: Parameters<typeof addMember>[2][] = [];
    for (const id of selection.memberIds) {
      const agent = await (await import('../agents')).getAgentForChatDispatch(userId, id, proof);
      authority();
      if (!agent) throw new Error('personal collaboration member unavailable');
      const actor = { kind: 'agent' as const, id, ...(id !== selection.ownerId ? { task_only: true as const } : {}), ...(agent.name ? { name: agent.name } : {}) };
      if (inviteRosterBefore) actors.push(actor);
      else {
        const roster = createReadInputProof(); roster.file(membersFile);
        await addMember(userId, cid, actor, undefined, () => { authority(); roster.assertCurrent(); return true; });
      }
    }
    if (inviteRosterBefore) await admitInviteMembers(userId, cid, actors, inviteRosterBefore, authority);
  }
  const members = await readMembers(userId, cid);
  authority();
  if (selection.memberIds.some(id => !members.actors.some(actor => actor.kind === 'agent' && actor.id === id))) {
    throw new Error('personal collaboration member unavailable');
  }
}

/** Only this owning user-submit entry may enroll a fresh personal selection.
 * Historical edits, forms, recovery and retries retain current roster authority. */
export async function send(input: SendInput) {
  return sendSubmission(input, true);
}

/** Title writes only run after the original accepted receipt is durable.
 * Check the placeholder/manual title under the conversation write queue. */
async function titleAcceptedConversation(userId: string, cid: string, text: string, assertAccount: () => void): Promise<void> {
  try {
    assertAccount();
    const isCurrent = () => { assertAccount(); return true; };
    const { autoTitle, updateConversationAtomic } = await import('../chats');
    const title = autoTitle(text);
    const updated = await updateConversationAtomic(userId, cid, current =>
      !current.title_manually_set && isPlaceholderTitle(current.title) ? { title } : null,
    undefined, isCurrent);
    if (!updated) return;
    assertAccount();
    const { generateConversationTitle } = await import('../conversation-title');
    assertAccount();
    const generated = await generateConversationTitle(userId, cid, text);
    if (!generated || generated === title) return;
    await updateConversationAtomic(userId, cid, current =>
      !current.title_manually_set && current.title === title ? { title: generated } : null,
    updated.project_id ?? null, isCurrent);
  } catch (err) {
    log.warn('accepted conversation title update failed', { cid: maskId(cid), error: logErrorRef(err) });
  }
}

export async function sendSubmission(
  input: SendInput,
  allowFreshMemberAdmission: boolean,
): Promise<{
  ok: boolean;
  accepted?: true;
  cid?: string;
  submit_request_id?: string;
  msg?: GroupMessage;
  error?: string;
  code?: 'E_RUNTIME_CONTINUATION_MODEL_LOCKED';
}> {
  const submission = await admitSubmission(input);
  if (!submission.ready) return submission.result;
  const releaseRoute = input.semantic_route === true ? holdSubmissionRoute(submissionRouteKey(submission)) : undefined;
  try {
    const route = await resolveSubmissionRoute(input, submission, allowFreshMemberAdmission);
    if (!route.ready) return route.result;
    const plan = await prepareSubmissionPlan(input, submission, route);
    if (!plan.ready) return plan.result;
    try {
      const result = await fileEditLock(submission.lockFile).runExclusive(async () => {
        const pending = await claimSubmission(input, allowFreshMemberAdmission, submission, route, plan);
        if (!pending.ready) return pending.result;

        return await persistSubmission(input, submission, route, plan, pending);
      });
      return await finishSubmission(result, submission, route, plan);
    } catch (err) {
      const { userId, cid } = submission;
      if (route.invite) {
        log.warn('collaboration invitation submission rejected', { cid: maskId(cid), error: logErrorRef(err) });
        return { ok: false, error: t('chat.invite_changed') };
      }
      log.error(`send failed user=${userId} cid=${cid}: ${(err as Error).message}`);
      return { ok: false, error: (err as Error).message };
    }
  } finally {
    releaseRoute?.();
  }
}

async function resolveSubmissionRoute(
  input: SendInput,
  submission: Extract<Awaited<ReturnType<typeof admitSubmission>>, { ready: true }>,
  allowFreshMemberAdmission: boolean,
) {
  const {
    confirmedFormSource, userId, cid, p3394_envelope, model_text, recall_projection_card,
    kstar_review_card, text, submitRequestId, identity, attachments, references, use_selections
  } = submission;
  let directForm: Awaited<ReturnType<typeof import('../cogseed_backend/direct-native-form').resolveDirectNativeForm>> = null;
  if (confirmedFormSource?.native_form_owner) {
    try {
      directForm = await (await import('../cogseed_backend/direct-native-form')).resolveDirectNativeForm(userId,cid,confirmedFormSource);
      submission.directFormFence = directForm?.isCurrent;
      submission.routineAccount = (await import('../../model/core-agent/session-store')).captureSessionAccountGuard(userId);
    } catch(error) {return { ready: false as const, result: {ok:false,error:(error as Error).message} };}
  }
  const formRun = confirmedFormSource?.run_id
    ? await (await import('./run_store')).readRun(userId, cid, confirmedFormSource.run_id) : null;
  if (confirmedFormSource?.run_id) {
    const run = formRun;
    if (!run || run.status === 'stopped' || (run.input_snapshot.personal_bot_owner_id || run.input_snapshot.direct_delivery)
      && !await isOriginalFormWaiting(userId, cid, confirmedFormSource)) {
      return { ready: false as const, result: { ok: false, error: 'form continuation is no longer waiting' } };
    }
  }
  // Personal recipient identity comes from the host binding. New interactive
  // work uses the bound-agent bus root; existing native waits/forms keep their
  // original executor and cannot be redirected by a structured recipient.
  let browserOwner: SubmitClaim['browser_owner'];
  let personalBotRoute: { agentId: string } | null = null;
  const suppressResponderInstruction = !!(confirmedFormSource || p3394_envelope || model_text
    || recall_projection_card || kstar_review_card || input.routineSubmission);
  let responderUpdate: import('./temporary-responder').ResponderUpdate | undefined;
  let invite: Awaited<ReturnType<typeof resolveCollaborationInvite>>;
  let resolvingInvite = false;
  let personalCollaboration: import('../personal_bot_collaboration').PersonalBotCollaboration | null = null;
  let personalFormContinuation: Awaited<ReturnType<typeof import('../personal_bot_collaboration').resolvePersonalBotFormContinuation>> = null;
  try {
    personalBotRoute = await (await import('../personal_bot')).resolvePersonalBotSendRoute(userId, cid);
  } catch (err) {
    return { ready: false as const, result: { ok: false, error: (err as Error).message || 'personal bot route unavailable' } };
  }
  const isGroup = !personalBotRoute && (await import('../chats')).readConversationSourceSync(userId, cid)?.kind === 'group';
  if (isGroup && formRun?.input_snapshot.direct_delivery && confirmedFormSource?.form) {
    personalFormContinuation = { run: formRun, actorId: confirmedFormSource.from, formId: confirmedFormSource.form.form_id };
  }
  if (directForm && confirmedFormSource?.form) personalFormContinuation={run:directForm.run,actorId:directForm.actorId,formId:confirmedFormSource.form.form_id};
  if (personalBotRoute) {
    const requested = typeof input.recipient_agent_id === 'string' ? input.recipient_agent_id.trim() : '';
    if (requested && !directForm) {
      try {
        personalFormContinuation = await (await import('../personal_bot_collaboration')).resolvePersonalBotFormContinuation(
          userId, cid, personalBotRoute.agentId, requested, text,
        );
      } catch (error) { return { ready: false as const, result: { ok: false, error: (error as Error).message } }; }
    }
    if (requested && requested !== personalBotRoute.agentId && !personalFormContinuation) {
      return { ready: false as const, result: { ok: false, error: 'personal bot conversation recipient mismatch' } };
    }
  }
  if (input.personalThreadContinuation && (!input.isCurrent || !personalFormContinuation
    || input.groupFormTaskOwner && (directForm || confirmedFormSource?.id !== input.groupFormTaskOwner.formMessageId
      || confirmedFormSource?.turn_id !== input.groupFormTaskOwner.formTurnId))) {
    return { ready: false as const, result: { ok: false, error: 'original thread form continuation unavailable' } };
  }
  let userRoute: ValidatedUserRoute | null = null;
  if (!personalBotRoute && !personalFormContinuation) {
    try {
      userRoute = await _validateUserRoute(userId, cid, input.recipient_agent_id, input.recipient_origin);
    } catch (err) {
      return { ready: false as const, result: { ok: false, error: (err as Error).message || 'invalid recipient route' } };
    }
  }
  // Execution selection is renderer-advisory until member identity and
  // server-owned source capabilities have both been classified below.
  let executionConfig: import('./bus').TurnExecutionConfig | null = null;
  // 多 Agent：成员 / 点名名单逐个核验；任一失效即整条拒绝，不静默部分执行
  // （FR-015）。点名是本条的派发对象，不能再叠加结构化单接收者路由。
  let memberIds: string[] = [];
  let mentionIds: string[] = [];
  let implicitActiveRecipient = '';
  let conversationSpaceMove: ConversationSpaceMove | undefined;
  let executionConfigs: Record<string, import('./bus').TurnExecutionConfig> | null = null;
  /** This submission will resume the active Runtime root task instead of
   *  entering the ordinary Group Chat executor. That path resolves its own
   *  execution context and has no execution-config input. */
  let nativeContinuation = false;
  let memberExternalIds: string[] = [];
  let dependencySteps: PlannedDependencyStep[] | undefined;
  try {
    memberIds = await _validateAgentIdList(userId, input.member_agent_ids, 'member_agent_ids');
    mentionIds = await _validateAgentIdList(userId, input.mention_agent_ids, 'mention_agent_ids', {
      preserveCommander: true,
    });
    if (isMainBotConversationId(cid) && !personalBotRoute && !confirmedFormSource && !p3394_envelope) {
      const group = await groupProfile(userId, cid);
      if (group || userRoute) {
        if (memberIds.length) throw new Error('main BOT roster is managed by the host');
        memberIds = await mainBotRoster(userId, cid);
        if (group && !userRoute && !mentionIds.length) {
          userRoute = await _validateUserRoute(userId, cid, group.owner || COMMANDER_ID, 'user_selection');
        }
        const targets = userRoute ? [userRoute.agentId] : mentionIds;
        if (targets.some(id => id !== COMMANDER_ID && !memberIds.includes(id))) throw new Error('Recipient outside group.');
      }
    }
    if (confirmedFormSource && (memberIds.length || mentionIds.length || input.execution_config || input.execution_configs)) throw new Error('form continuation cannot change frozen scope');
    if (mentionIds.length && userRoute && !isGroup) throw new Error('mention route conflicts with recipient route');
    if ((personalBotRoute || isGroup) && mentionIds.includes(COMMANDER_ID)) throw new Error(t('errors.choose_group_recipient'));
    if (isGroup && userRoute) {
      if (userRoute.origin === 'user_selection' && !mentionIds.length) mentionIds = [userRoute.agentId];
      userRoute = null; // A cached floor is never a permanent group recipient.
    }
    if (!mentionIds.length && !suppressResponderInstruction && isGroup && !submission.priorDecision) {
      const { previousExecutors } = await import('./message-routing');
      mentionIds = await previousExecutors(userId, cid, text, references);
    }
    if (isGroup && !personalFormContinuation) {
      const { routeGroupMessage } = await import('./message-routing');
      const automatic = input.semantic_route === true && !suppressResponderInstruction && !references?.length && !mentionIds.length;
      const selected = submission.priorDecision?.recipients ?? mentionIds;
      mentionIds = await shareGroupRouteSelection(submissionRouteKey(submission), () => automatic
        ? selectDurableGroupRoute(userId, submission, memberIds, input.exclude_from_learning === true)
        : routeGroupMessage(userId, cid, text, selected, memberIds));
      memberIds = [...new Set([...memberIds, ...mentionIds])];
      if (references?.some(ref => ref.source_cid !== cid)) throw new Error('group reference outside conversation');
    }
    if (personalBotRoute) {
      if (personalFormContinuation && (memberIds.length || mentionIds.length)) throw new Error('form continuation cannot change collaboration members');
      // Continue an already-live native owner in its original executor. Routine
      // admission likewise retains its existing native fresh-root/fence path.
      if (!personalFormContinuation && !input.routineSubmission && !memberIds.length && !mentionIds.length) {
        const tasks = await import('../cogseed_backend/task-store');
        const prior = await tasks.readLatestCogSeedTaskForAgent(userId, cid, personalBotRoute.agentId);
        if (prior?.status === 'waiting_user' && prior.errorCode === 'browser_verification_required'
          && !confirmedFormSource && !await _readSubmitClaimForSubmit(userId, cid, submitRequestId)) {
          return { ready: false as const, result: { ok: false, error: t('cogseed.browser_verification_required') } };
        }
        if (input.isCurrent && !confirmedFormSource && !input.recipient_agent_id && !p3394_envelope
          && !input.model_text && !input.use_selections?.length && !input.execution_configs && !input.execution_config
          && (!prior || ['completed', 'cancelled', 'failed'].includes(prior.status))
          && (await import('../cogseed_backend/browser-intent')).requestsBrowserTask(text)) {
          const agent = await (await import('../agents')).getAgentForChatDispatch(userId, personalBotRoute.agentId);
          if (agent && (!agent.runtime?.kind || agent.runtime.kind === 'in_process')) {
            const binding = await (await import('../personal_bot')).getPersonalBotBinding(userId, cid);
            if (!binding?.availability.canSend || binding.agentId !== personalBotRoute.agentId) throw new Error('browser owner unavailable');
            browserOwner = { agentId: binding.agentId, spaceId: binding.spaceId ?? null };
          }
        }
        nativeContinuation = !!prior && !prior.parentTaskId && tasks.isRuntimeOwnedCogSeedTask(prior)
          && ['created', 'queued', 'running', 'waiting_user', 'recoverable'].includes(prior.status);
      }
      if (allowFreshMemberAdmission && !memberIds.length && !mentionIds.length && !personalFormContinuation
        && !input.routineSubmission && !suppressResponderInstruction && !nativeContinuation && !browserOwner
        && !input.forwarded_from && responderInstruction(text) === undefined) {
        resolvingInvite = true;
        invite = await resolveCollaborationInvite(userId, cid, personalBotRoute.agentId, text,
          _stableSubmitId('msg_', identity), _stableSubmitId('run_', identity), submitRequestId, submission.priorInvite);
        resolvingInvite = false;
        if (invite?.kind === 'delivery') {
          personalCollaboration = invite.selection;
          memberIds = mentionIds = invite.selection.requiredIds;
        }
      }
      if (!invite && !mentionIds.length && !suppressResponderInstruction && !nativeContinuation && !browserOwner) {
        const { previousExecutors } = await import('./message-routing');
        mentionIds = await previousExecutors(userId, cid, text, references);
      }
      if (!invite && !personalFormContinuation && !input.routineSubmission && !nativeContinuation && !browserOwner) personalCollaboration = await (await import('../personal_bot_collaboration')).resolvePersonalBotCollaboration(
        userId, cid, personalBotRoute.agentId, memberIds, mentionIds,
      );
    }
    if (!invite && personalCollaboration && !suppressResponderInstruction) {
      responderUpdate = await (await import('../personal_bot_collaboration')).resolvePersonalResponder(
        userId, cid, personalCollaboration, mentionIds, text, _stableSubmitId('msg_', identity),
      );
    }
    const dependencyCandidates = personalCollaboration ? personalCollaboration.requiredIds : mentionIds;
    const dependencyRequested = (isGroup || personalCollaboration)
      && !personalFormContinuation && !confirmedFormSource
      && (!!submission.priorDecision?.steps?.length
        || (requestsDependencyPlan(text)
          && (!!input.mention_agent_ids?.length || dependencyCandidates.length > 1)));
    if (dependencyRequested) {
      const roster = personalCollaboration
        ? (await (await import('../personal_bot_collaboration')).readPersonalBotCollaborationRoster(
          userId, cid, personalCollaboration.ownerId, personalCollaboration.memberIds)).members
        : await (await import('./message-routing')).groupDependencyRoster(userId, cid);
      const admitted = admitSubmissionDependencies({
        taskId: _stableSubmitId('run_', identity),
        text,
        selectedAgentIds: dependencyCandidates,
        roster,
        ...(submission.priorDecision?.steps ? { priorSteps: submission.priorDecision.steps } : {}),
      });
      if (!admitted.ok) throw new Error(t('errors.choose_group_recipient'));
      dependencySteps = admitted.steps;
      mentionIds = admitted.selectedAgentIds;
      if (personalCollaboration) personalCollaboration.requiredIds = mentionIds;
    }
    if (!invite && !isGroup && !personalCollaboration && (!userRoute || userRoute.agentId === COMMANDER_ID) && !memberIds.length
      && mentionIds.every(id => id === COMMANDER_ID)
      && !attachments?.length && !references?.length && !use_selections?.length
      && !model_text && !p3394_envelope && !recall_projection_card && !kstar_review_card) {
      conversationSpaceMove = parseConversationSpaceMove(text);
    }
    // 个人 Bot 会话不解析隐含楼层收件人：那会附加 forceTo，使首轮失去
    // "隐含楼层"语义而改走 Group Chat 执行器。楼层已在主进程写好。
    if (!personalBotRoute && !isGroup && !conversationSpaceMove && !userRoute && !memberIds.length && !mentionIds.length) {
      const activeRecipient = !suppressResponderInstruction && responderInstruction(text) === null
        ? COMMANDER_ID : (await readState(userId, cid)).active_recipient || '';
      if (activeRecipient === COMMANDER_ID) implicitActiveRecipient = COMMANDER_ID;
      else if (safeId(activeRecipient) && activeRecipient !== USER_ID) {
        const validated = await _validateAgentIdList(
          userId,
          [activeRecipient],
          'active_recipient',
          { preserveCommander: true },
        );
        implicitActiveRecipient = validated[0] || '';
      }
    }
    // 外接实例名单：派发时用来源判定，避免内部配置串到外接（FR-007）。
    const selectedAgentIds = Array.from(new Set([
      ...(invite?.kind === 'notice' ? [personalBotRoute!.agentId] : invite ? [] : personalCollaboration?.memberIds || []),
      ...memberIds,
      ...mentionIds,
      ...(userRoute ? [userRoute.agentId] : []),
      ...(implicitActiveRecipient ? [implicitActiveRecipient] : []),
    ])).filter((id) => !RESERVED_IDS.has(id));
    memberExternalIds = (await classifyRecipientRuntimes(userId, selectedAgentIds)).externalIds;
    if (input.execution_config !== undefined && input.execution_configs !== undefined) {
      throw new Error('ambiguous execution configs');
    }
    let rawSourceConfigs: unknown = input.execution_configs;
    if (rawSourceConfigs === undefined && input.execution_config !== undefined) {
      const external = new Set(memberExternalIds);
      const sources = new Set(
        selectedAgentIds.length
          ? selectedAgentIds.map((id) => external.has(id) ? id : 'internal')
          : ['internal'],
      );
      if (sources.size !== 1) throw new Error('execution_configs required for multiple sources');
      rawSourceConfigs = { [Array.from(sources)[0]]: input.execution_config };
    }
    if (rawSourceConfigs !== undefined) {
      const capabilities = await _executionSourceCapabilities(userId, selectedAgentIds);
      executionConfigs = _validateExecutionConfigMapForSources(rawSourceConfigs, capabilities);
    }
    if (executionConfigs && Object.keys(executionConfigs).length === 1) {
      executionConfig = Object.values(executionConfigs)[0];
    }
    // A Runtime continuation has no execution-config input: `startNativeFollowup`
    // only forwards isCurrent/acceptance/browser/root flags to
    // `startCogSeedInteractiveFollowup`, and that entry point resumes the same
    // task with the Runtime context it resolves itself. Accepting a valid
    // per-message model/effort here would let the UI imply a change the resumed
    // task never receives. Reject before claiming or writing a message; do not
    // create a new task or fall back to another executor. A retry without the
    // override continues the original task, and clearing/cancelling the waiting
    // task lets a later message choose a model normally.
    if (nativeContinuation && !conversationSpaceMove && executionConfigs) {
      return {
        ready: false as const,
        result: { ok: false, code: 'E_RUNTIME_CONTINUATION_MODEL_LOCKED' as const, error: t('cogseed.execution_config_continuation_locked') },
      };
    }
  } catch (err) {
    return { ready: false as const, result: { ok: false, error: resolvingInvite || invite || submission.priorInvite ? t('chat.invite_changed') : (err as Error).message || 'invalid member selection' } };
  }
  return {
    ready: true as const, conversationSpaceMove, personalCollaboration, mentionIds, isGroup, dependencySteps, invite,
    directDelivery: isGroup || !!personalCollaboration?.requiredIds.some(id => id !== personalBotRoute?.agentId),
    personalFormContinuation, userRoute, implicitActiveRecipient, memberIds, personalBotRoute,
    browserOwner, memberExternalIds, executionConfigs, responderUpdate, suppressResponderInstruction,
    executionConfig,
    get directForm() { return directForm; },
    set directForm(value: typeof directForm) { directForm = value; },
  };
}

async function prepareSubmissionPlan(
  input: SendInput,
  submission: Extract<Awaited<ReturnType<typeof admitSubmission>>, { ready: true }>,
  route: Extract<Awaited<ReturnType<typeof resolveSubmissionRoute>>, { ready: true }>,
) {
  const {
    references, model_text, decodedForm, reservedFormKey, recall_projection_card, kstar_review_card,
    p3394_envelope, text, userId, cid, identity
  } = submission;
  const {
    conversationSpaceMove, personalCollaboration, mentionIds, personalFormContinuation, userRoute,
    implicitActiveRecipient, memberIds, personalBotRoute
  } = route;
  const batch = input.composer_references;
  if (submission.priorInvite && !route.invite || route.invite?.kind === 'delivery' && (batch || references?.length || input.attachments?.length)) {
    return { ready: false as const, result: { ok: false, error: t('chat.invite_changed') } };
  }
  if (batch !== undefined && (!batch || !input.isCurrent || !input.submit_request_id || conversationSpaceMove
    || references?.length || model_text || input.routineSubmission || input.personalThreadContinuation
    || decodedForm || reservedFormKey || recall_projection_card || kstar_review_card || p3394_envelope)) {
    return { ready: false as const, result: { ok: false, error: INVALID_BATCH } };
  }
  const moveOnly = !!conversationSpaceMove && !conversationSpaceMove.followUp;
  const invitedSource = route.invite?.kind === 'delivery' ? route.invite.source : undefined;
  const notice = route.invite?.kind === 'notice';
  const taskText = invitedSource?.text ?? conversationSpaceMove?.followUp ?? text;
  await seedReservedActors(userId, cid);
  // 空间任务引用合并（标准 composer @ 产物/资产 → task_references）：所有发送路径
  // （conversations.sendStream / groupChat.send IPC）都汇聚到这里，引用才能真正随消息发出。
  // Only legacy orchestration uses Commander for sequential work.
  const requiresSequential = route.dependencySteps?.some(step => step.depends_on.length > 0) ?? detectSequentialIntent(taskText);
  const deferToCommander = !route.directDelivery && !personalCollaboration && shouldDeferToCommanderForOrder({
    requiresSequential,
    mentionIds,
  });
  let merged: Awaited<ReturnType<typeof _mergeTaskReferences>>;
  let resolvedReferences: ChatMessageReference[];
  try {
    // A move changes the space before execution. Carry the user's remaining
    // text without adding inferred references from the previous space.
    merged = invitedSource
      ? { refs: undefined, modelText: invitedSource.text, assetRefs: [] }
      : notice ? { refs: references, modelText: undefined, assetRefs: [] }
      : conversationSpaceMove
      ? { refs: undefined, modelText: conversationSpaceMove.followUp, assetRefs: [] }
      : batch ? { refs: undefined, modelText: undefined, assetRefs: [] }
        : await _mergeTaskReferences(userId, cid, text, references, model_text);
    resolvedReferences = invitedSource ? invitedSource.references ?? []
      : await _resolveMessageReferences(userId, merged.refs, notice);
  } catch (err) {
    return { ready: false as const, result: { ok: false, error: route.invite ? t('chat.invite_changed') : (err as Error).message || 'invalid submission references' } };
  }
  const deterministicRunId = notice ? route.invite!.origin.sourceRunId
    : personalFormContinuation?.run.run_id || _stableSubmitId('run_', identity);
  const deterministicMessageId = _stableSubmitId('msg_', identity);
  const runMentionIds = Array.from(new Set([
    ...(notice ? [personalBotRoute!.agentId] : personalCollaboration ? personalCollaboration.requiredIds : mentionIds),
    ...(userRoute && userRoute.agentId !== COMMANDER_ID ? [userRoute.agentId] : []),
    ...(implicitActiveRecipient && implicitActiveRecipient !== COMMANDER_ID
      ? [implicitActiveRecipient]
      : []),
  ]));
  // Decide exactly once. A validated continuation owns its recipient even
  // when the current conversation has a different default assistant.
  let forceTo: string[] = [];
  if (notice) forceTo = [USER_ID];
  else if (personalFormContinuation) forceTo = [personalFormContinuation.actorId];
  else if (conversationSpaceMove || deferToCommander) forceTo = [COMMANDER_ID];
  else if (personalCollaboration) forceTo = personalCollaboration.requiredIds;
  else if (mentionIds.length) forceTo = mentionIds;
  else if (userRoute) forceTo = [userRoute.agentId];
  else if (implicitActiveRecipient) forceTo = [implicitActiveRecipient];
  const candidateRecipients = Array.from(new Set([
    COMMANDER_ID,
    ...memberIds,
    ...runMentionIds,
    ...(userRoute ? [userRoute.agentId] : []),
    ...(implicitActiveRecipient ? [implicitActiveRecipient] : []),
    // 个人 Bot 会话不生成结构化路由，收件人来自楼层；但稳定的派发 turn id 必须
    // 覆盖真正的收件人，否则 enqueue 会以「turn id 未覆盖所有可执行收件人」拒绝。
    ...(personalBotRoute ? [personalBotRoute.agentId] : []),
    ...(personalFormContinuation ? [personalFormContinuation.actorId] : []),
  ]));
  const deterministicTurnIds = Object.fromEntries(candidateRecipients.map((recipientId) => [
    recipientId,
    _stableSubmitId('turn-submit-', { ...identity, recipient_id: recipientId }),
  ]));
  return {
    ready: true as const, batch, deterministicRunId, deterministicMessageId, deterministicTurnIds,
    moveOnly, runMentionIds, requiresSequential, merged, forceTo, taskText,
    executionMemberIds: notice ? [personalBotRoute!.agentId] : invitedSource ? memberIds : personalCollaboration?.memberIds || memberIds,
    invitedSource, notice,
    get resolvedReferences() { return resolvedReferences; },
    set resolvedReferences(value: typeof resolvedReferences) { resolvedReferences = value; },
  };
}

async function claimSubmission(
  input: SendInput,
  allowFreshMemberAdmission: boolean,
  submission: Extract<Awaited<ReturnType<typeof admitSubmission>>, { ready: true }>,
  route: Extract<Awaited<ReturnType<typeof resolveSubmissionRoute>>, { ready: true }>,
  plan: Extract<Awaited<ReturnType<typeof prepareSubmissionPlan>>, { ready: true }>,
) {
  const {
    userId, cid, submitRequestId, payloadHash, text, refreshRoutineFence, assertCurrent,
    confirmedFormSource, writeClaim
  } = submission;
  const {
    personalBotRoute, browserOwner, conversationSpaceMove, personalFormContinuation,
    personalCollaboration
  } = route;
  const { batch, deterministicRunId, deterministicMessageId, deterministicTurnIds } = plan;
  let claim = await _readSubmitClaimForSubmit(userId, cid, submitRequestId);
  if (claim && claim.payload_hash !== payloadHash) {
    return { ready: false as const, result: { ok: false, error: 'submit request ID payload conflict' } };
  }
  if (input.routineSubmission && claim) {
    if(claim.state!=='accepted')return { ready: false as const, result: {ok:false,error:'routine submission awaiting reconciliation'} };
    const valid=await (await import('../personal_bot_routine_dispatch')).validatePersonalBotRoutineReplay(userId,cid,submitRequestId,text,input.routineSubmission);
    const original = await _loadClaimedMessage(userId,cid,claim.message_id);
    return { ready: false as const, result: valid&&original ? {ok:true,msg:original} : {ok:false,error:'routine receipt unavailable'} };
  }
  await refreshRoutineFence();
  // Another submitter may have consumed this invitation after admission.
  // An accepted payload is already a receipt, never a fresh routing choice.
  if (claim?.state === 'accepted' && claim.route_decision?.scope_version?.startsWith('invite_msg_')) {
    const msg = await _loadClaimedMessage(userId, cid, claim.message_id);
    return { ready: false as const, result: { ok: true, ...(msg ? { msg } : {}) } };
  }
  if (route.invite?.kind === 'notice') await assertInviteDecisionCurrent(userId, cid, route.invite);
  if (claim && route.invite?.kind === 'notice' && claim.invite_notice !== route.invite.reply) {
    throw new Error(t('chat.invite_changed'));
  }
  const freshClaim = !claim;
  const owner = personalBotRoute?.agentId;
  const scope = route.isGroup ? await groupRouteScope(userId, cid) : route.invite?.origin.inviteId;
  let decision = claim?.route_decision;
  if (decision) {
    if (decision.state !== 'decided' || decision.owner_agent_id !== owner
      || decision.scope_version !== scope) {
      throw new Error(t('errors.choose_group_recipient'));
    }
    const expected = {
      payloadHash, recipients: plan.forceTo, requiresSequential: plan.requiresSequential,
      owner, scopeVersion: scope,
    };
    if (!submissionRouteDecisionMatches(decision, expected)) {
      // Semantic selection freezes only the chosen recipient list before the
      // shared dependency planner runs. Fill that reservation once from the
      // same submission's validated plan; a plan that already carries steps is
      // a final decision and may not be rewritten by a replay.
      if (decision.steps !== undefined
        || !plan.forceTo.every(id => decision?.recipients?.includes(id))) {
        throw new Error(t('errors.choose_group_recipient'));
      }
      decision = refineSubmissionRouteDecision(decision, expected, route.dependencySteps);
      claim = { ...claim!, route_decision: decision, updated_at: nowIso() };
      await writeClaim(claim);
    }
  }
  if (claim?.browser_owner && (!input.isCurrent || personalBotRoute?.agentId !== claim.browser_owner.agentId)) {
    return { ready: false as const, result: { ok: false, error: 'browser submission owner changed' } };
  }
  let composer: Awaited<ReturnType<typeof prepareComposerBatch>> | undefined;
  if (batch && (!claim || route.invite)) {
    try {
      composer = await prepareComposerBatch(userId, { cid, requestId: submitRequestId, items: batch,
        runId: deterministicRunId, messageId: deterministicMessageId, isCurrent: assertCurrent });
    } catch {
      return { ready: false as const, result: { ok: false, error: INVALID_BATCH } };
    }
  }
  const invite = route.invite;
  let resources: Awaited<ReturnType<typeof captureInviteResources>> | undefined;
  if (invite && (invite.kind === 'delivery' || invite.origin.sourceMessageId === deterministicMessageId)) {
    if (composer) plan.resolvedReferences = composer.references;
    resources = await captureInviteResources(userId, cid, owner!, invite.origin.spaceId, plan.resolvedReferences,
      (invite.kind === 'delivery' ? invite.source.attachments : input.attachments) ?? []);
    if (invite.kind === 'delivery' || claim) {
      if (resources.fingerprint !== invite.origin.resourceFingerprint) throw new Error(t('chat.invite_changed'));
    } else if (resources.fingerprint) {
      invite.origin.resourceFingerprint = resources.fingerprint;
      if (invite.update.next) invite.update.next.resourceFingerprint = resources.fingerprint;
    }
  }
  if (claim && invite && (!isDeepStrictEqual(claim.invite?.origin, invite.origin)
    || !isDeepStrictEqual(claim.invite.update, invite.update))) throw new Error(t('chat.invite_changed'));
  if (!claim) {
    claim = {
      version: 1,
      request_id: submitRequestId,
      payload_hash: payloadHash,
      state: 'preparing',
      ...(input.exclude_from_learning === true && !confirmedFormSource ? {task_learning_deny:true as const} : {}),
      updated_at: nowIso(),
      run_id: deterministicRunId,
      message_id: deterministicMessageId,
      recipient_ids: [],
      dispatch_turn_ids: deterministicTurnIds,
      ...(invite?.kind === 'notice' ? { invite_notice: invite.reply } : {}),
      ...(invite ? { invite: { origin: invite.origin, update: invite.update, previousMessageId: invite.previousMessageId,
        ...(invite.kind === 'delivery' ? { membership: { before: inviteRosterStamp(userId, cid), complete: false } } : {}) } } : {}),
      route_decision: {
        ...freezeSubmissionRoute(payloadHash, plan.forceTo, plan.requiresSequential, owner, scope),
        ...(route.dependencySteps ? { steps: route.dependencySteps } : {}),
      },
      ...(browserOwner ? { browser_owner: browserOwner } : {}),
      ...(conversationSpaceMove ? { conversation_space_move: true as const } : {}),
    };
    await writeClaim(claim);
  }
  if (claim.state === 'accepted') {
    const original = await _loadClaimedMessage(userId, cid, claim.message_id);
    return { ready: false as const, result: { ok: true, ...(original ? { msg: original } : {}) } };
  }

  // The existing submit owner is held. Register before Run/message creation;
  // no not-yet-created Run is used to mint the first source fact.
  if (claim.task_learning_unresolved) throw new Error('task_scope_source_unverifiable');
  if (claim.task_learning_deny && claim.state === 'preparing') {
    const {withPreparingTaskLearningAdmission}=await import('./task-learning-admission');
    const {registerTaskScopeDeny}=await import('../cognition/source-control');
    const {cognitionMessageSourceRef}=await import('../cognition/source-locator');
    const control=await withPreparingTaskLearningAdmission(userId,{conversationId:cid,submitRequestId,
      payloadHash,ownerRunId:claim.run_id,rootMessageId:claim.message_id},cap=>registerTaskScopeDeny(userId,
        cognitionMessageSourceRef(cid,{id:claim!.message_id,text}),cap));
    claim={...claim,task_learning_deny_refs:[{...control.task_scope_deny!,sourceControlId:control.id}]};
    await writeClaim(claim);
  } else if (confirmedFormSource?.run_id && !claim.task_learning_deny_refs) {
    const original=await(await import('./run_store')).readRun(userId,cid,confirmedFormSource.run_id);
    const inherited=taskLearningMetadata(original?.input_snapshot);
    if(inherited.task_learning_unresolved)throw new Error('task_scope_source_unverifiable');
    if(inherited.task_learning_deny_refs){claim={...claim,...inherited};await writeClaim(claim);}
  }

  if (plan.invitedSource) {
    const inherited = taskLearningMetadata(plan.invitedSource);
    if (inherited.task_learning_unresolved) throw new Error('task_scope_source_unverifiable');
    if (inherited.task_learning_deny_refs) {
      claim = { ...claim, task_learning_deny_refs: normalizeTaskLearningDenyRefs([
        ...(claim.task_learning_deny_refs ?? []), ...inherited.task_learning_deny_refs,
      ]) };
      await writeClaim(claim);
    }
  }

  const acceptPersisted = async (persisted: GroupMessage) => {
    if (input.routineSubmission) return {ok:false as const,error:'routine submission awaiting reconciliation'};
    if (claim.invite) {
      await recoverInviteSubmit(userId, cid, claim, persisted, () => { submission.assertTitleAccount(); return assertCurrent(); });
      claim = { ...claim, state: 'accepted', invite: undefined, invite_notice: undefined,
        updated_at: nowIso(), recipient_ids: persisted.to.slice() };
      await writeClaim(claim);
      return { ok: true as const, msg: persisted };
    }
    claim = {
      ...claim!,
      invite_notice: undefined,
      state: 'message_persisted',
      updated_at: nowIso(),
      recipient_ids: persisted.to.slice(),
    };
    await writeClaim(claim);
    await _recoverPersistedSubmit(userId, cid, claim, persisted, claim.browser_owner && input.isCurrent
      ? { isCurrent: assertCurrent } : input.personalThreadContinuation
      ? { isCurrent: assertCurrent, groupFormTaskOwner: input.groupFormTaskOwner } : undefined);
    claim = { ...claim, retired_invite: undefined, state: 'accepted', updated_at: nowIso() };
    await writeClaim(claim);
    return { ok: true as const, msg: persisted };
  };

  const alreadyPersisted = await _loadClaimedMessage(userId, cid, claim.message_id);
  if (alreadyPersisted) return { ready: false as const, result: acceptPersisted(alreadyPersisted) };
  if (claim.browser_owner && (!browserOwner || browserOwner.spaceId !== claim.browser_owner.spaceId)) {
    return { ready: false as const, result: { ok: false, error: 'browser submission scope changed' } };
  }
  if (batch) {
    composer ??= await prepareComposerBatch(userId, { cid, requestId: submitRequestId, items: batch,
      runId: claim.run_id, messageId: claim.message_id, isCurrent: assertCurrent });
    plan.resolvedReferences = composer.references;
  }

  if (route.directForm && confirmedFormSource) {
    route.directForm = await (await import('../cogseed_backend/direct-native-form')).resolveDirectNativeForm(userId,cid,confirmedFormSource,`req-followup-${claim.message_id}`);
    submission.directFormFence=route.directForm!.isCurrent;submission.directFormFence();
  }
  if (personalFormContinuation) {
    const store = await import('./run_store');
    const current = await store.readRun(userId, cid, claim.run_id);
    const actor = current?.actors.find(row => row.agent_id === personalFormContinuation!.actorId);
    if (!current || !actor) throw new Error('form continuation task unavailable');
    if (actor.terminal === 'pending') {
      if (actor.retry_operation_id !== submitRequestId) throw new Error('form continuation already active');
    } else {
      if (actor.terminal !== 'blocked' || actor.reason !== 'waiting_user') throw new Error('form continuation is no longer waiting');
      const targets = current.input_snapshot.direct_delivery ? [actor.agent_id] : [actor.agent_id, ...current.actors.filter(row => row.terminal === 'blocked' && (row.reason === 'no_terminal'
        || current.input_snapshot.personal_bot_root && row.agent_id === current.input_snapshot.personal_bot_owner_id && row.reason === 'waiting_user')).map(row => row.agent_id)];
      if (!await store.prepareRunRetry(userId, cid, claim.run_id, targets, submitRequestId, undefined,
        input.personalThreadContinuation ? assertCurrent : undefined)) throw new Error('form continuation could not resume original run');
    }
  }

  if (personalCollaboration) {
    // The claim write can overlap revocation, expiry or a space change.
    // Recheck before touching membership and retain the scope at rename.
    const membership = claim.invite?.membership;
    if (invite) {
      await assertInviteDecisionCurrent(userId, cid, invite);
      resources?.assertCurrent();
    }
    try {
      await _admitPersonalSelection(userId, cid, personalCollaboration,
        (membership ? !membership.complete : freshClaim) && allowFreshMemberAdmission && !confirmedFormSource && !personalFormContinuation,
        invite ? () => {
          invite.assertScope();
          if (Date.parse(invite.origin.expiresAt) <= Date.now()) throw new Error(t('chat.invite_changed'));
        } : undefined, membership?.before);
    } catch (error) {
      if (invite?.update.previous) {
        await (await import('./state')).discardStaleCollaborationInvite(userId, cid, invite.update.previous);
      }
      throw error;
    }
    if (membership && !membership.complete) {
      membership.complete = true;
      await writeClaim(claim);
    }
  }
  return {
    ready: true as const, composer, acceptPersisted, resources,
    get claim() { return claim; },
    set claim(value: typeof claim) { claim = value; },
  };
}

async function persistSubmission(
  input: SendInput,
  submission: Extract<Awaited<ReturnType<typeof admitSubmission>>, { ready: true }>,
  route: Extract<Awaited<ReturnType<typeof resolveSubmissionRoute>>, { ready: true }>,
  plan: Extract<Awaited<ReturnType<typeof prepareSubmissionPlan>>, { ready: true }>,
  pending: Extract<Awaited<ReturnType<typeof claimSubmission>>, { ready: true }>,
) {
  const {
    userId, cid, assertCurrent, text, confirmedFormSource, submitRequestId, routineFence,
    recall_projection_card, kstar_review_card, p3394_envelope, writeClaim
  } = submission;
  const {
    personalCollaboration, invite, memberExternalIds, executionConfigs, responderUpdate,
    personalFormContinuation, suppressResponderInstruction, userRoute, directDelivery,
    conversationSpaceMove, executionConfig
  } = route;
  const { moveOnly, runMentionIds, requiresSequential, merged, forceTo, invitedSource, executionMemberIds } = plan;
  const { attachments, use_selections } = invitedSource ?? submission;
  const { composer, acceptPersisted } = pending;
  // The host-only command uses the submit claim for idempotency. A turn
  // with a follow-up task also needs its ordinary collaboration ledger.
  if (!moveOnly) {
    const { readRun } = await import('./run_store');
    if (!await readRun(userId, cid, pending.claim.run_id)) {
      await _submitPersistenceHooksForTest?.beforeRunWrite?.();
      assertCurrent();
      const createdRunId = await _startRunForSubmit({
        ...(invite ? { collaborationInvite: invite.origin, inviteUnavailable: plan.notice && !invite.update.next } : {}),
        ...(pending.claim.task_learning_deny_refs ? {taskLearningDenyRefs:normalizeTaskLearningDenyRefs(pending.claim.task_learning_deny_refs)} : {}),
        ...(submission.routineOrigin ? {routineSubmission:submission.routineOrigin} : {}),
        userId,
        cid,
        text: invitedSource?.text ?? text,
        directDelivery,
        memberIds: executionMemberIds,
        mentionIds: runMentionIds,
        externalIds: memberExternalIds,
        executionConfigs,
        attachments: attachments ? [...attachments] : [],
        references: plan.resolvedReferences,
        requiresSequential,
        dependencySteps: route.dependencySteps,
        ...(personalCollaboration || plan.notice ? { personalBotOwnerId: route.personalBotRoute!.agentId, personalBotRoot: true } : {}),
        runId: pending.claim.run_id,
      });
      if (createdRunId !== pending.claim.run_id || !await readRun(userId, cid, pending.claim.run_id)) {
        throw new Error('collaboration run persistence failed');
      }
    }
  }

  if (directDelivery && !personalFormContinuation) {
    const frozen = (await (await import('./run_store')).readRun(userId, cid, pending.claim.run_id))?.input_snapshot;
    if (!frozen?.direct_delivery || !sameFormValues(frozen.mention_agent_ids, forceTo)) throw new Error('submission recipients changed');
  }
  let inviteAccess: (() => void) | undefined;
  if (personalCollaboration) {
    const run = await (await import('./run_store')).readRun(userId, cid, pending.claim.run_id);
    if (!run || run.status !== 'running') throw new Error('personal collaboration run is not active');
    const access = await (await import('../personal_bot_collaboration')).capturePersonalBotCollaborationAccess(
      userId, cid, run, executionMemberIds);
    access();
    if (invitedSource) inviteAccess = access;
    if (responderUpdate && !personalCollaboration.requiredIds.every(id => run.input_snapshot.mention_agent_ids.includes(id))) {
      throw new Error('personal responder submission changed');
    }
  }

  if (personalFormContinuation && confirmedFormSource) {
    await (await import('./form-continuation')).admitNativeFormAnswer(userId,cid,pending.claim.run_id,confirmedFormSource,
      submitRequestId,pending.claim.message_id,pending.claim.dispatch_turn_ids[personalFormContinuation.actorId],
      input.personalThreadContinuation ? assertCurrent : undefined);
  }

  try {
    const inviteCurrent = () => {
      submission.assertTitleAccount();
      invite.assertScope();
      inviteAccess?.();
      return assertCurrent();
    };
    if (invite) {
      const snapshot = (await (await import('./run_store')).readRun(userId, cid, pending.claim.run_id))?.input_snapshot;
      if (!isDeepStrictEqual(snapshot?.collaboration_invite, invite.origin)
        || snapshot.personal_bot_owner_id !== route.personalBotRoute.agentId
        || (invitedSource || invite.origin.sourceMessageId === pending.claim.message_id)
          && (!isDeepStrictEqual(snapshot.references, plan.resolvedReferences)
            || !isDeepStrictEqual(snapshot.attachment_ids, attachments ?? []))) throw new Error(t('chat.invite_changed'));
      await assertInviteDecisionCurrent(userId, cid, invite);
      inviteCurrent();
    }
    else assertCurrent();
    const msg = await enqueue({
      ...(input.isCurrent || routineFence || route.directForm ? {isCurrent:assertCurrent} : {}),
      ...(invite ? { isCurrent: inviteCurrent, collaborationInviteUpdate: invite.update } : {}),
      ...(!invite && route.personalBotRoute ? {
        onRetiringInvite: async previous => {
          pending.claim = { ...pending.claim, retired_invite: previous, updated_at: nowIso() };
          await writeClaim(pending.claim);
        },
      } : {}),
      ...(plan.notice ? { internalControl: true, inviteNotice: true as const } : {}),
      ...(input.groupFormTaskOwner ? { groupFormTaskOwner: input.groupFormTaskOwner } : {}),
      ...(input.routineSubmission ? {requireFreshRoot:true} : {}),
      ...(pending.claim.browser_owner ? { browserTask: true } : {}),
      ...(input.routineSubmission || route.directForm ? {onNativeAccepted:()=>{submission.nativeAccepted=true;}} : {}),
      ...taskLearningMetadata(pending.claim),
      uid: userId,
      cid,
      fromActorId: USER_ID,
      text,
      // Current renderer/IPC submissions are identity-structured. Raw
      // display-name text is presentation only and must never be upgraded
      // into a recipient by the legacy bus parser.
      structuredUserSubmission: true,
      ...(input.forwarded_from ? { forwarded_from: input.forwarded_from } : {}),
      suppressResponderInstruction,
      ...(responderUpdate ? { responderUpdate } : {}),
      actionRequestId: submitRequestId,
      messageId: pending.claim.message_id,
      dispatchTurnIds: pending.claim.dispatch_turn_ids,
      ...(merged.modelText && merged.modelText.trim() ? { model_text: merged.modelText } : {}),
      ...(merged.assetRefs.length ? { space_asset_refs: merged.assetRefs } : {}),
      ...(attachments && attachments.length ? { attachments: [...attachments] } : {}),
      ...(use_selections && use_selections.length ? { use_selections } : {}),
      ...(plan.resolvedReferences.length ? { references: plan.resolvedReferences } : {}),
      ...(composer ? { authorizeComposerReferences: composer.authorize, projection_receipt: composer.receipt } : {}),
      ...(invite ? { authorizeComposerReferences: async () => {
        const checkComposer = await composer?.authorize();
        const previous = invite.update.previous;
        if (previous?.inviteId === invite.origin.inviteId && await inviteNoticeStatus(userId, cid, previous) !== 'current') {
          throw new Error(t('chat.invite_changed'));
        }
        // Invoked under the JSONL line lock, after all async preparation.
        return () => {
          checkComposer?.();
          pending.resources?.assertCurrent();
          inviteCurrent();
          if (Date.parse(invite.origin.expiresAt) <= Date.now()) throw new Error(t('chat.invite_changed'));
        };
      } } : {}),
      ...(recall_projection_card ? { recall_projection_card } : {}),
      ...(kstar_review_card ? { kstar_review_card } : {}),
      ...(userRoute ? { userRoute } : {}),
      ...(forceTo.length ? { forceTo } : {}),
      ...(conversationSpaceMove ? { conversationSpaceMove } : {}),
      ...(!moveOnly ? { runId: pending.claim.run_id } : {}),
      ...(executionConfig ? { executionConfig } : {}),
      ...(executionConfigs ? { memberConfigs: executionConfigs } : {}),
      ...(memberExternalIds.length
        ? { memberConfigScope: { external_ids: memberExternalIds } }
        : {}),
      ...(!plan.notice && (executionMemberIds.length || runMentionIds.length || executionConfigs)
        ? {
          member_snapshot: {
            member_agent_ids: executionMemberIds,
            ...(directDelivery ? { direct_delivery: true as const } : {}),
            ...(personalCollaboration ? { personal_bot_owner_id: personalCollaboration.ownerId, personal_bot_root: true as const } : {}),
            ...(runMentionIds.length
              ? { mention_agent_ids: runMentionIds, mention_order: runMentionIds }
              : {}),
            ...(memberExternalIds.length ? { external_agent_ids: memberExternalIds } : {}),
            ...(requiresSequential ? { requires_sequential: true } : {}),
            ...(executionConfigs ? { execution_configs: executionConfigs } : {}),
          },
        }
        : {}),
      ...(p3394_envelope ? { p3394_envelope } : {}),
      ...(personalFormContinuation ? {
        // A confirmed reply has already passed original form, task, member
        // and account checks. It belongs to that same actor, not a new
        // mention requiring another wake decision.
        ...(!route.directForm && personalFormContinuation.run.input_snapshot.personal_bot_root
          ? { userRoute: { agentId: personalFormContinuation.actorId, origin: 'form_continuation' as const } } : {}),
        member_snapshot: {
          member_agent_ids: personalFormContinuation.run.input_snapshot.member_agent_ids,
          ...(personalFormContinuation.run.input_snapshot.direct_delivery ? { direct_delivery: true as const } : {}),
          personal_bot_owner_id: personalFormContinuation.run.input_snapshot.personal_bot_owner_id,
          ...(personalFormContinuation.run.input_snapshot.personal_bot_root ? { personal_bot_root: true as const } : {}),
          mention_agent_ids: personalFormContinuation.run.input_snapshot.mention_agent_ids,
          external_agent_ids: personalFormContinuation.run.input_snapshot.external_agent_ids,
        },
        ...(personalFormContinuation.run.input_snapshot.source_configs ? {
          memberConfigs: personalFormContinuation.run.input_snapshot.source_configs,
          memberConfigScope: { external_ids: personalFormContinuation.run.input_snapshot.external_agent_ids },
        } : {}),
      } : {}),
    });
    if (invite?.kind === 'notice') {
      await enqueueInviteNotice(userId, cid, pending.claim, inviteCurrent);
    }
    assertCurrent();
    await _submitPersistenceHooksForTest?.afterMessageAppend?.();
    assertCurrent();
    pending.claim = {
      ...pending.claim,
      invite_notice: undefined,
      state: 'message_persisted',
      updated_at: nowIso(),
      recipient_ids: msg.to.slice(),
    };
    await writeClaim(pending.claim);
    pending.claim = { ...pending.claim, invite: undefined, retired_invite: undefined, state: 'accepted', updated_at: nowIso() };
    await writeClaim(pending.claim);
    return { ok: true, msg };
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'TEST_CRASH_AFTER_MESSAGE_APPEND') {
      return { ok: false, error: (err as Error).message };
    }
    const persisted = await _loadClaimedMessage(userId, cid, pending.claim.message_id);
    if (persisted && (!plan.notice || await _loadClaimedMessage(userId, cid, 'notice_' + persisted.id))) {
      return acceptPersisted(persisted);
    }
    if (!persisted && invitedSource) {
      // A transient write failure may still belong to this live claim. A
      // stopped, expired or superseded question can never admit its delivery.
      const { readRun, stopRun } = await import('./run_store');
      const delivery = await readRun(userId, cid, pending.claim.run_id);
      if (delivery?.status === 'running' && delivery.actors.every(actor => !actor.dispatched.length)
        && !await readInviteDeliveryEvidence(userId, delivery)) {
        await stopRun(userId, cid, delivery.run_id, { reason: 'invite_not_delivered' });
      }
    }
    throw err;
  }
}

async function finishSubmission(
  result: Awaited<ReturnType<typeof sendSubmission>>,
  submission: Extract<Awaited<ReturnType<typeof admitSubmission>>, { ready: true }>,
  route: Extract<Awaited<ReturnType<typeof resolveSubmissionRoute>>, { ready: true }>,
  plan: Extract<Awaited<ReturnType<typeof prepareSubmissionPlan>>, { ready: true }>,
) {
  const { confirmedFormSource, userId, cid, assertTitleAccount, acceptanceReceipt } = submission;
  const { conversationSpaceMove } = route;
  const { moveOnly, taskText, batch } = plan;
  if (result.ok && !plan.notice && !moveOnly && !confirmedFormSource) {
    void titleAcceptedConversation(userId, cid, taskText, assertTitleAccount);
  }
  if (result.ok && !conversationSpaceMove && !batch) {
    try {
      const chats = await import('../chats');
      await chats.updateConversation(userId, cid, { task_references: [] });
    } catch (clearErr) {
      log.warn(`clear task_references failed user=${userId} cid=${cid}: ${(clearErr as Error).message}`);
    }
  }
  return result.ok ? { ...result, ...acceptanceReceipt } : result;
}
