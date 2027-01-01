import { taskLearningMetadata } from '../cogseed_backend/types';
import type { TaskLearningDenyRef } from '../cognition/task-learning-boundary';
import * as fs from 'node:fs';
import * as fsp from 'node:fs/promises';
import * as path from 'node:path';
import { t } from '../../i18n';
import { conversationLayout } from '../../util/project-layout';
import { isDeepStrictEqual } from 'node:util';
import { findJsonlRecord, readJson, readJsonl, safeId, writeJson } from '../../storage';
import { cogSeedRequestFingerprint } from '../cogseed_backend/request-fingerprint';
import { COMMANDER_ID, USER_ID, readState, decodeInvite, repairInviteIntent, type CollaborationInviteUpdate, INVITE_TTL_MS } from './state';
import { enqueue, recoverPersistedUserDispatch } from './bus';
import { parseConversationSpaceMove } from './conversation-space-change';
import type { GroupMessage } from './visibility';
import { decodeSubmission } from './router';
import { inviteNoticeStatus } from './personal-collaboration-invite';
import { mainJsonlFile } from './message-revisions';
import type { SendInput } from './index';
import { decodeDirectSteps, type PlannedDependencyStep } from './dependency-plan';

// ─── 提交幂等（PRD EC-07 / 设计 §7） ──────────────────────────────────────
// 复用失败回合重试的 claim 模式：同一 submit_request_id 只允许一次 enqueue。
// 响应丢失后渲染层用同一个 id 重发 → 命中 claim 返回原消息，而不是新建运行。

/** The durable routing decision for one submit. A request first reserves its
 * claim with `pending`, the holder registers `started` and its processing
 * generation before waiting for an optional routing model, and only the same
 * generation may write the frozen `decided` selection back under the lock.
 * Old claims written before this field remain readable; replay re-validates
 * any recovered selection and never silently starts a second semantic pick. */
export interface SubmitRouteDecision {
  state: 'pending' | 'started' | 'decided';
  generation?: string;
  started_at?: string;
  decided_at?: string;
  recipients?: string[];
  scope_version?: string;
  steps?: PlannedDependencyStep[];
  owner_agent_id?: string;
  requires_sequential?: boolean;
  input_version?: string;
}

export interface SubmitClaim {
  version: 1;
  request_id: string;
  payload_hash: string;
  state: 'preparing' | 'message_persisted' | 'accepted';
  browser_owner?: { agentId: string; spaceId: string | null };
  updated_at: string;
  run_id: string;
  message_id: string;
  recipient_ids: string[];
  dispatch_turn_ids: Record<string, string>;
  conversation_space_move?: true;
  task_learning_deny?: true;
  task_learning_deny_refs?: TaskLearningDenyRef[];
  task_learning_unresolved?: true;
  route_decision?: SubmitRouteDecision;
  /** Retained only until the host's reply and the user row are both durable. */
  invite_notice?: string;
  /** Ordinary submissions retain the displaced wait until its Run has settled. */
  retired_invite?: import('./state').PendingCollaborationInvite;
  /** A preparing claim owns exactly one frozen notice or delivery. */
  invite?: {
    origin: import('./run_store').CollaborationInviteOrigin;
    previousMessageId: string | null;
    update: CollaborationInviteUpdate;
    membership?: { before: string; complete: boolean };
  };
}

type SubmitPersistenceHooks = {
  beforeClaimWrite?: () => void | Promise<void>;
  beforeRunWrite?: () => void | Promise<void>;
  afterMessageAppend?: () => void | Promise<void>;
};

export let _submitPersistenceHooksForTest: SubmitPersistenceHooks | null = null;

export function _setSubmitPersistenceHooksForTest(hooks: SubmitPersistenceHooks | null): void {
  _submitPersistenceHooksForTest = hooks;
}

function _submitClaimFile(userId: string, cid: string, requestId: string, projectHint?: string | null): string {
  return path.join(conversationLayout(userId, cid, projectHint).groupDir, 'submit-claims', `${requestId}.json`);
}

/** Strict read of the routing-decision extension. Absent keeps legacy claims
 * readable; a present but malformed record is never silently treated as empty. */
function _normSubmitRouteDecision(raw: unknown, payloadHash: string): SubmitRouteDecision | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  if (r.state === 'pending') {
    if (Object.keys(r).some((key) => key !== 'state')) return null;
    return { state: 'pending' };
  }
  if (r.state !== 'started' && r.state !== 'decided') return null;
  if (typeof r.generation !== 'string' || !safeId(r.generation)) return null;
  if (typeof r.started_at !== 'string' || !Number.isFinite(Date.parse(r.started_at))) return null;
  if (r.state === 'started') {
    if (r.decided_at !== undefined || r.recipients !== undefined || r.scope_version !== undefined
      || r.owner_agent_id !== undefined || r.requires_sequential !== undefined || r.input_version !== undefined) return null;
    return { state: 'started', generation: r.generation, started_at: r.started_at };
  }
  if (typeof r.decided_at !== 'string' || !Number.isFinite(Date.parse(r.decided_at))) return null;
  if (!Array.isArray(r.recipients)) return null;
  const recipients: string[] = [];
  for (const id of r.recipients) {
    if (typeof id !== 'string' || !safeId(id) || recipients.includes(id)) return null;
    recipients.push(id);
  }
  if (r.owner_agent_id !== undefined && (typeof r.owner_agent_id !== 'string' || !safeId(r.owner_agent_id))) return null;
  if (typeof r.requires_sequential !== 'boolean') return null;
  if (r.scope_version !== undefined && (typeof r.scope_version !== 'string' || !safeId(r.scope_version))) return null;
  if (typeof r.input_version !== 'string' || !safeId(r.input_version) || r.input_version !== payloadHash) return null;
  return {
    state: 'decided',
    generation: r.generation,
    started_at: r.started_at,
    decided_at: r.decided_at,
    recipients,
    ...(typeof r.scope_version === 'string' ? { scope_version: r.scope_version } : {}),
    ...(typeof r.owner_agent_id === 'string' ? { owner_agent_id: r.owner_agent_id } : {}),
    requires_sequential: r.requires_sequential,
    input_version: r.input_version,
  };
}

export function _normSubmitClaim(raw: unknown, requestId: string): SubmitClaim | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Partial<SubmitClaim>;
  if (r.browser_owner !== undefined && (!r.browser_owner || !safeId(r.browser_owner.agentId)
    || (r.browser_owner.spaceId !== null && !safeId(r.browser_owner.spaceId)))) return null;
  if (r.task_learning_deny !== undefined && r.task_learning_deny !== true) return null;
  if (r.version !== 1 || r.request_id !== requestId) return null;
  if (r.state !== 'preparing' && r.state !== 'message_persisted' && r.state !== 'accepted') return null;
  if (typeof r.updated_at !== 'string' || !Number.isFinite(Date.parse(r.updated_at))) return null;
  if (typeof r.payload_hash !== 'string' || !safeId(r.payload_hash)) return null;
  if (typeof r.run_id !== 'string' || !safeId(r.run_id)) return null;
  if (typeof r.message_id !== 'string' || !safeId(r.message_id)) return null;
  if (!Array.isArray(r.recipient_ids) || r.recipient_ids.some((id) => !safeId(id))) return null;
  if (!r.dispatch_turn_ids || typeof r.dispatch_turn_ids !== 'object' || Array.isArray(r.dispatch_turn_ids)) return null;
  const dispatchTurnIds: Record<string, string> = {};
  for (const [recipientId, turnId] of Object.entries(r.dispatch_turn_ids)) {
    if (!safeId(recipientId) || typeof turnId !== 'string' || !safeId(turnId)) return null;
    dispatchTurnIds[recipientId] = turnId;
  }
  let routeDecision: SubmitRouteDecision | undefined;
  if (r.route_decision !== undefined) {
    const normalized = _normSubmitRouteDecision(r.route_decision, r.payload_hash);
    if (!normalized || normalized.state !== 'decided' && r.state !== 'preparing') return null;
    if (r.route_decision.steps !== undefined) {
      const steps = decodeDirectSteps(r.route_decision.steps, r.run_id, normalized.recipients ?? []);
      if (!steps || steps.some(step => step.depends_on.length > 0) !== normalized.requires_sequential) return null;
      normalized.steps = steps;
    }
    routeDecision = normalized;
  }
  if (r.invite_notice !== undefined && (typeof r.invite_notice !== 'string' || !r.invite_notice.trim()
    || r.state !== 'preparing' || !routeDecision?.scope_version?.startsWith('invite_msg_')
    || !routeDecision.owner_agent_id || routeDecision.recipients?.length !== 1
    || routeDecision.recipients[0] !== USER_ID)) return null;
  const retired = decodeInvite(r.retired_invite);
  if (r.retired_invite !== undefined && (!retired || !isDeepStrictEqual(retired, r.retired_invite)
    || r.state === 'accepted' || r.invite || retired.sourceRunId === r.run_id
    || retired.ownerId !== routeDecision?.owner_agent_id)) return null;
  if (r.invite !== undefined) {
    const { origin, update, previousMessageId, membership } = r.invite ?? {};
    const next = decodeInvite(update?.next);
    const previous = decodeInvite(update?.previous);
    const delivery = update?.reason === 'invite_confirmed';
    if (!origin || !update || !routeDecision?.owner_agent_id || routeDecision.scope_version !== origin.inviteId
      || origin.inviteId !== 'invite_' + origin.sourceMessageId || !safeId(origin.sourceRunId) || !safeId(origin.sourceMessageId)
      || origin.spaceId !== null && !safeId(origin.spaceId)
      || Date.parse(origin.expiresAt) - Date.parse(origin.createdAt) !== INVITE_TTL_MS
      || previousMessageId !== null && !safeId(previousMessageId)
      || !isDeepStrictEqual(previous, update.previous) || !isDeepStrictEqual(next, update.next)
      || next && (next.promptMessageId !== r.message_id || next.inviteId !== origin.inviteId)
      || [previous, next].some(row => row && row.inviteId === origin.inviteId && (
        row.ownerId !== routeDecision.owner_agent_id || row.spaceId !== origin.spaceId || row.sourceRunId !== origin.sourceRunId
        || row.createdAt !== origin.createdAt || row.expiresAt !== origin.expiresAt || row.resourceFingerprint !== origin.resourceFingerprint))
      || update.reason && (!previous || next || previous.inviteId !== origin.inviteId
        || !['invite_confirmed', 'invite_cancelled', 'invite_unavailable'].includes(update.reason))
      || (delivery ? origin.submitRequestId !== requestId || !membership || typeof membership.complete !== 'boolean' || typeof membership.before !== 'string'
        || r.run_id === origin.sourceRunId || routeDecision.recipients?.length !== 1
        || !previous?.candidates.some(row => row.agentId === routeDecision!.recipients![0] && row.name === origin.selectedName)
        : origin.submitRequestId !== undefined || !!membership || r.run_id !== origin.sourceRunId || routeDecision.recipients?.[0] !== USER_ID)) return null;
  }
  return {
    version: 1,
    request_id: requestId,
    payload_hash: r.payload_hash,
    state: r.state,
    updated_at: r.updated_at,
    run_id: r.run_id,
    message_id: r.message_id,
    recipient_ids: Array.from(new Set(r.recipient_ids)),
    dispatch_turn_ids: dispatchTurnIds,
    ...(r.browser_owner ? { browser_owner: { agentId: r.browser_owner.agentId, spaceId: r.browser_owner.spaceId } } : {}),
    ...(r.task_learning_deny === true ? {task_learning_deny:true as const} : {}),
    ...taskLearningMetadata(r),
    ...(r.conversation_space_move === true ? { conversation_space_move: true as const } : {}),
    ...(routeDecision ? { route_decision: routeDecision } : {}),
    ...(r.invite_notice ? { invite_notice: r.invite_notice } : {}),
    ...(r.invite ? { invite: r.invite } : {}),
    ...(retired ? { retired_invite: retired } : {}),
  };
}

/** The original submission and a retry interrupted between the two appends
 * use the same notice id. Only the most recent user intent can be repaired.
 * A retry cannot re-open an invitation or alter its offered candidates. */
export async function enqueueInviteNotice(
  userId: string, cid: string, claim: SubmitClaim, isCurrent: () => boolean,
) {
  const ownerId = claim.route_decision?.owner_agent_id;
  const run = await (await import('./run_store')).readRun(userId, cid, claim.run_id);
  const origin = run?.input_snapshot.collaboration_invite;
  const state = await readState(userId, cid);
  const chats = await import('../chats');
  const conversation = chats.readConversationSourceSync(userId, cid);
  const reason = run?.actors[0]?.reason;
  const waiting = reason === 'waiting_user' && run?.status === 'blocked';
  if (!claim.invite_notice || !ownerId || !origin || run.input_snapshot.direct_delivery
    || origin.inviteId !== claim.route_decision.scope_version || run.input_snapshot.personal_bot_owner_id !== ownerId
    || state.latest_user_recipient_intent?.messageId !== claim.message_id
    || conversation?.personal_bot_agent_id !== ownerId || (conversation.space_id || null) !== origin.spaceId
    || (waiting ? state.pending_collaboration_invite?.inviteId !== origin.inviteId
      || state.pending_collaboration_invite.promptMessageId !== claim.message_id
      : reason !== 'invite_cancelled' && reason !== 'invite_unavailable')) {
    throw new Error(t('chat.invite_changed'));
  }
  const scope = chats.captureConversationSourceScopeGuard(userId, conversation);
  await enqueue({
    uid: userId, cid, fromActorId: ownerId, forceTo: [USER_ID], text: claim.invite_notice,
    turn_end: true, source_msg_id: claim.message_id, internalControl: true, inviteNotice: true,
    runId: claim.run_id, messageId: 'notice_' + claim.message_id,
    isCurrent: () => { scope(); return (!waiting || Date.parse(origin.expiresAt) > Date.now()) && isCurrent(); },
    ...taskLearningMetadata(claim),
  });
}

export async function _readSubmitClaim(userId: string, cid: string, requestId: string): Promise<SubmitClaim | null> {
  try {
    return _normSubmitClaim(await readJson(_submitClaimFile(userId, cid, requestId)), requestId);
  } catch {
    return null;
  }
}

export async function _writeSubmitClaim(
  userId: string,
  cid: string,
  requestId: string,
  claim: SubmitClaim,
  isCurrent?: () => boolean,
): Promise<void> {
  const file = _submitClaimFile(userId, cid, requestId);
  await _submitPersistenceHooksForTest?.beforeClaimWrite?.();
  await writeJson(file, claim, isCurrent);
}

export async function _clearSubmitClaim(userId: string, cid: string, requestId: string): Promise<void> {
  try {
    await fsp.unlink(_submitClaimFile(userId, cid, requestId));
  } catch {
    /* already gone */
  }
}

/** 命中已接受的 claim 时取回原消息（回读失败也要返回"已接受"，不能变成第二次运行）。 */
export async function _loadClaimedMessage(userId: string, cid: string, messageId: string): Promise<GroupMessage | undefined> {
  try {
    const rows = await readJsonl<GroupMessage>(mainJsonlFile(userId, cid), 10_000);
    return rows.find((row) => row.id === messageId);
  } catch {
    return undefined;
  }
}

export function _submitConversationLockFile(userId: string, cid: string): string {
  return path.join(conversationLayout(userId, cid).groupDir, 'submit-claims', '.conversation-submit.lock');
}

export function _stableSubmitId(
  prefix: 'run_' | 'msg_' | 'turn-submit-',
  input: Record<string, unknown>,
): string {
  const kind = prefix === 'run_'
    ? 'submit_run'
    : prefix === 'msg_'
      ? 'submit_message'
      : 'submit_turn';
  return `${prefix}${cogSeedRequestFingerprint(kind, input).slice(0, 24)}`;
}

/** Select the host owner scope. Only the general submit operation retains
 * the legacy no-metadata path; source/evidence readers must have an owner. */
async function _resolveSubmitClaimReadFile(
  userId: string, cid: string, requestId: string, allowMissingOwner: boolean,
): Promise<string> {
  if (!safeId(requestId)) throw new Error('invalid submit request id');
  const { getConversation, readCogSeedConversationDeliveryBinding } = await import('../chats');
  const conversation = await getConversation(userId, cid);
  if (!conversation) {
    if (allowMissingOwner) {
      // getConversation filters tombstones. Check the original durable owner
      // before retaining legacy semantics; an active/deleted owner is never
      // treated as missing, and rejected owner reads propagate unchanged.
      const binding = await readCogSeedConversationDeliveryBinding(userId, cid);
      if (binding.state === 'missing') return _submitClaimFile(userId, cid, requestId);
    }
    throw new Error('submit claim conversation unavailable');
  }
  if (conversation.deleted_at) throw new Error('submit claim conversation unavailable');
  // A legacy global-path probe may cache null for this cid. A known owner
  // always pins its persisted project/global scope instead of that hint.
  const projectHint = conversation.project_id ?? null;
  if (projectHint !== null && !safeId(projectHint)) throw new Error('invalid submit claim project scope');
  return _submitClaimFile(userId, cid, requestId, projectHint);
}

async function _readSubmitClaimFileStrict(file: string, requestId: string): Promise<SubmitClaim | null> {
  const raw = await readJson<unknown>(file);
  const claim = _normSubmitClaim(raw, requestId);
  if (fs.existsSync(file) && !claim) throw new Error('invalid durable submit claim');
  return claim;
}

/** Source/evidence read: a generic submit receipt is not conversation authority. */
export async function _readSubmitClaimStrict(
  userId: string,
  cid: string,
  requestId: string,
): Promise<SubmitClaim | null> {
  return _readSubmitClaimFileStrict(await _resolveSubmitClaimReadFile(userId, cid, requestId, false), requestId);
}

/** Compatibility is private to the original send/idempotency operation. */
export async function _readSubmitClaimForSubmit(userId: string, cid: string, requestId: string): Promise<SubmitClaim | null> {
  return _readSubmitClaimFileStrict(await _resolveSubmitClaimReadFile(userId, cid, requestId, true), requestId);
}

/**
 * A delivery Run exists before consent is consumed and before the user row.
 * Boot may retain a live preparation, but Retry requires both durable receipts.
 */
export async function readInviteDeliveryEvidence(userId: string, run: import('./run_store').RunRecord) {
  const { cid, input_snapshot: snapshot } = run;
  const origin = snapshot.collaboration_invite;
  if (!snapshot.direct_delivery || !origin?.submitRequestId) return;
  const claim = await _readSubmitClaimStrict(userId, cid, origin.submitRequestId);
  if (!claim || claim.run_id !== run.run_id || claim.route_decision?.scope_version !== origin.inviteId
    || claim.route_decision.owner_agent_id !== snapshot.personal_bot_owner_id
    || !isDeepStrictEqual(claim.route_decision.recipients, snapshot.mention_agent_ids)
    || !claim.dispatch_turn_ids[snapshot.mention_agent_ids[0]]
    || claim.state !== 'accepted' && (!claim.invite?.membership?.complete
      || !isDeepStrictEqual(claim.invite.origin, origin))) return;
  const source = await (await import('./run_store')).readRun(userId, cid, origin.sourceRunId);
  const { selectedName, submitRequestId, ...waitingOrigin } = origin;
  if (!source || !selectedName || !isDeepStrictEqual(source.input_snapshot.collaboration_invite, waitingOrigin)
    || source.input_snapshot.personal_bot_owner_id !== snapshot.personal_bot_owner_id
    || source.submitted_text !== snapshot.submitted_text
    || !isDeepStrictEqual(source.input_snapshot.references, snapshot.references)
    || !isDeepStrictEqual(source.input_snapshot.attachment_ids, snapshot.attachment_ids)) return;
  const consumed = source.invite_consumption?.submitRequestId === submitRequestId
    && source.invite_consumption.deliveryRunId === run.run_id;
  const row = await findJsonlRecord<GroupMessage>(mainJsonlFile(userId, cid), msg => msg.id === claim.message_id);
  if (row) {
    if (!consumed || row.from !== USER_ID || row.deleted_by_user || row.deleted_at
      || row.action_request_id !== submitRequestId || row.run_id !== run.run_id
      || !isDeepStrictEqual(row.to, snapshot.mention_agent_ids)
      || !isDeepStrictEqual(row.attachments ?? [], snapshot.attachment_ids)
      || !isDeepStrictEqual(row.references ?? [], snapshot.references)) return;
    return { claim, confirmed: true };
  }
  if (claim.state === 'preparing' && Date.parse(origin.expiresAt) > Date.now()
    && (consumed || source.status === 'blocked' && source.actors[0]?.reason === 'waiting_user')
    && claim.invite?.update.previous
    && isDeepStrictEqual((await readState(userId, cid)).pending_collaboration_invite, claim.invite.update.previous)
    && await inviteNoticeStatus(userId, cid, claim.invite.update.previous) === 'current') {
    return { claim, confirmed: false };
  }
}

/** Repair the state rename and the source Run before acknowledging a
 * persisted invite. A later user intent always wins over an old notice. */
export async function recoverInviteSubmit(
  userId: string, cid: string, claim: SubmitClaim, msg: GroupMessage, isCurrent: () => boolean,
): Promise<void> {
  const { readRun, settleCollaborationInvite } = await import('./run_store');
  const run = await readRun(userId, cid, claim.run_id);
  const frozen = claim.invite;
  const owner = claim.route_decision?.owner_agent_id;
  const chats = await import('../chats');
  const conversation = chats.readConversationSourceSync(userId, cid);
  if (!frozen || !run || !owner || !conversation || conversation.personal_bot_agent_id !== owner
    || (conversation.space_id ?? null) !== frozen.origin.spaceId || run.input_snapshot.personal_bot_owner_id !== owner
    || !isDeepStrictEqual(run.input_snapshot.collaboration_invite, frozen.origin)
    || msg.id !== claim.message_id || msg.run_id !== claim.run_id || msg.action_request_id !== claim.request_id
    || msg.from !== USER_ID || msg.deleted_at || msg.deleted_by_user || !isDeepStrictEqual(msg.to, claim.route_decision.recipients)
    || !!run.input_snapshot.direct_delivery !== (frozen.update.reason === 'invite_confirmed')) throw new Error(t('chat.invite_changed'));
  const scope = chats.captureConversationSourceScopeGuard(userId, conversation);
  const current = () => { scope(); return isCurrent(); };
  const { previous, next, reason } = frozen.update;
  const latest = await findJsonlRecord<GroupMessage>(mainJsonlFile(userId, cid), row => row.from === USER_ID);
  if (latest?.id === msg.id) {
    await repairInviteIntent(userId, cid, msg.id, frozen.previousMessageId, frozen.update, current);
  } else if (!latest || next && !await _loadClaimedMessage(userId, cid, 'notice_' + msg.id)) {
    throw new Error(t('chat.invite_changed'));
  }
  if (previous && previous.inviteId !== next?.inviteId) {
    await settleCollaborationInvite(userId, cid, previous, reason ?? 'invite_superseded',
      reason === 'invite_confirmed' ? { submitRequestId: claim.request_id, deliveryRunId: claim.run_id } : undefined, current);
  }
  if (run.input_snapshot.direct_delivery) {
    if (!frozen.membership?.complete) throw new Error(t('chat.invite_changed'));
    await _recoverPersistedSubmit(userId, cid, claim, msg, { isCurrent: current });
  } else {
    const notice = await _loadClaimedMessage(userId, cid, 'notice_' + msg.id);
    if (!notice) await enqueueInviteNotice(userId, cid, claim, current);
    else if (notice.run_id !== run.run_id || notice.from !== owner || notice.deleted_at || notice.deleted_by_user
      || !isDeepStrictEqual(notice.to, [USER_ID]) || claim.invite_notice && notice.text !== claim.invite_notice) {
      throw new Error(t('chat.invite_changed'));
    }
  }
  current();
}

export async function _recoverPersistedSubmit(
  userId: string,
  cid: string,
  claim: SubmitClaim,
  msg: GroupMessage,
  continuation?: Pick<SendInput, 'isCurrent' | 'groupFormTaskOwner'>,
): Promise<void> {
  const retired = claim.retired_invite;
  if (retired) {
    if (msg.from !== USER_ID || msg.id !== claim.message_id || msg.action_request_id !== claim.request_id
      || msg.run_id !== claim.run_id) throw new Error(t('chat.invite_changed'));
    await (await import('./run_store')).settleCollaborationInvite(userId, cid, retired,
      Date.parse(retired.expiresAt) <= Date.now() ? 'invite_expired' : 'invite_superseded', undefined, continuation?.isCurrent);
  }
  if (claim.browser_owner && (msg.run_id !== claim.run_id || msg.to.length !== 1
    || msg.to[0] !== claim.browser_owner.agentId || !continuation?.isCurrent)) {
    throw new Error('browser submission identity changed');
  }
  if (decodeSubmission(msg.text)) {
    const source=(await readJsonl<GroupMessage>(mainJsonlFile(userId,cid),100_000)).find(m=>m.native_form_owner && m.form?.submit_request_id===claim.request_id);
    if(source){
      await (await import('../cogseed_backend/direct-native-form')).resumeDirectFormMessage(
        userId,cid,source,msg,undefined,continuation?.isCurrent);
      return;
    }
  }
  if (await (await import('./bus')).recoverNativeFormResult(userId,cid,claim.run_id,claim.request_id)) return;
  const conversationSpaceMove = claim.conversation_space_move ? parseConversationSpaceMove(msg.text) : undefined;
  for (const recipientId of msg.to) {
    if (recipientId === USER_ID) continue;
    const turnId = claim.dispatch_turn_ids[recipientId];
    if (!turnId) throw new Error('persisted submit claim is missing a dispatch turn id');
    await recoverPersistedUserDispatch({
      uid: userId,
      cid,
      messageId: claim.message_id,
      actionRequestId: claim.request_id,
      ...(claim.browser_owner ? { browserOwner: claim.browser_owner } : {}),
      recipientId,
      turnId,
      ...continuation,
      ...(recipientId === COMMANDER_ID && conversationSpaceMove ? { conversationSpaceMove } : {}),
    });
  }
}
