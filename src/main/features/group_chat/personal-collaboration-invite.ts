/** User-facing invite decisions. A lookup is never a member admission.
 * The submit owner compares the pending state again before enrollment and
 * the bus consumes it with the first durable user append. */
import { isDeepStrictEqual } from 'node:util';
import { t } from '../../i18n';
import { findJsonlRecord, nowIso } from '../../storage';
import { conversationMessageReadFile } from '../../util/project-layout';
import { captureConversationSourceScopeGuard, readConversationSourceSync } from '../chats';
import { captureSessionAccountGuard } from '../../model/core-agent/session-store';
import { listPersonalCollaborationCandidates, personalCollaborationCandidate, resolvePersonalBotCollaboration,
  type PersonalBotCollaboration, type PersonalCollaborationCandidate } from '../personal_bot_collaboration';
import { collaborationTarget, normalizeCollaborationName, parsePendingInviteFollowUp, parsePersonalCollaborationIntent,
  type CollaborationTarget } from './personal-collaboration-intent';
import { INVITE_TTL_MS, readState, USER_ID, type CollaborationInviteUpdate, type PendingCollaborationInvite } from './state';
import type { SubmitClaim } from './submit-claims';
import { readRun, type InviteConsumption, type CollaborationInviteOrigin } from './run_store';
import type { GroupMessage } from './visibility';

type InviteDecision = {
  previousMessageId: string | null;
  consumption?: InviteConsumption;
  origin: CollaborationInviteOrigin;
  update: CollaborationInviteUpdate;
  assertScope: () => void;
} & (
  | { kind: 'notice'; reply: string }
  | { kind: 'delivery'; selection: PersonalBotCollaboration; source: GroupMessage }
);

function matches(rows: PersonalCollaborationCandidate[], target: CollaborationTarget) {
  for (const key of target.lookupKeys) {
    const found = rows.filter(row => normalizeCollaborationName(row.name).toLowerCase() === key.toLowerCase());
    if (found.length) return found;
  }
  return [];
}

function selectionPrompt(rows: PersonalCollaborationCandidate[]) {
  const options = rows.map((row, i) => {
    const source = row.kind === 'external' ? 'external' : row.source ?? 'native';
    const detail = [t('chat.invite_source_' + source), row.description].filter(Boolean).join(' · ');
    return [String(i + 1) + '.', row.displayName || t('chat.invite_unnamed'), '—', detail].join(' ');
  });
  return t('chat.invite_select', { options: options.join('\n') });
}

function unavailable(row?: PersonalCollaborationCandidate) {
  const reason = row?.primaryReason ?? row?.reasons[0] ?? 'unknown';
  return t('chat.invite_unavailable_' + reason);
}

/** Actor replies can arrive without changing the latest user intent. JSONL
 * order, including while holding the append lock, decides which question owns a reply. */
export async function inviteNoticeStatus(userId: string, cid: string, invite: PendingCollaborationInvite) {
  let superseded = false;
  const prompt = await findJsonlRecord<GroupMessage>(conversationMessageReadFile(userId, cid), row => {
    if (row.id === 'notice_' + invite.promptMessageId) return true;
    if (!row.deleted_at && !row.deleted_by_user && (row.from === USER_ID || row.to?.includes(USER_ID))) superseded = true;
    return false;
  });
  if (prompt?.run_id !== invite.sourceRunId || prompt.from !== invite.ownerId || prompt.deleted_at || prompt.deleted_by_user
    || !isDeepStrictEqual(prompt.to, [USER_ID])) return 'invalid';
  return superseded ? 'superseded' : 'current';
}

async function readWaitingRequest(userId: string, cid: string, invite: PendingCollaborationInvite, replay?: InviteConsumption) {
  const run = await readRun(userId, cid, invite.sourceRunId);
  const origin = run?.input_snapshot.collaboration_invite;
  // Only an interrupted submit with the same durable receipt may finish
  // its own append after it won against Stop.
  const consumed = replay && run?.status === 'stopped' && run.actors[0]?.reason === 'invite_confirmed'
    && isDeepStrictEqual(run.invite_consumption, replay);
  if (!run || !consumed && (run.status !== 'blocked' || run.actors[0]?.reason !== 'waiting_user')
    || run.input_snapshot.direct_delivery || run.input_snapshot.personal_bot_owner_id !== invite.ownerId
    || run.submitted_text !== invite.originalText || origin?.inviteId !== invite.inviteId
    || origin.sourceMessageId !== invite.sourceMessageId || origin.spaceId !== invite.spaceId
    || origin.createdAt !== invite.createdAt || origin.resourceFingerprint !== invite.resourceFingerprint
    || origin.expiresAt !== invite.expiresAt) return;
  // A partial append (including a crash before the state rename) cannot
  // turn a second "yes" into a new grant or approve an unseen prompt.
  const file = conversationMessageReadFile(userId, cid);
  const latest = await findJsonlRecord<GroupMessage>(file, row => row.from === USER_ID && !row.deleted_at && !row.deleted_by_user);
  const notice = await inviteNoticeStatus(userId, cid, invite);
  if (notice === 'superseded') return notice;
  if (notice !== 'current') return;
  if (latest?.id !== invite.promptMessageId || latest.run_id !== invite.sourceRunId || latest.deleted_at || latest.deleted_by_user) return;
  const source = latest.id === invite.sourceMessageId ? latest
    : await findJsonlRecord<GroupMessage>(file, row => row.id === invite.sourceMessageId);
  if (source?.from !== USER_ID || source.run_id !== invite.sourceRunId || source.deleted_at || source.deleted_by_user
    || source.text !== invite.originalText || !isDeepStrictEqual(source.references ?? [], run.input_snapshot.references)
    || !isDeepStrictEqual(source.attachments ?? [], run.input_snapshot.attachment_ids) || !isDeepStrictEqual(source.to, [USER_ID])) return;
  return source;
}

export async function resolveCollaborationInvite(
  userId: string, cid: string, ownerId: string, text: string, messageId: string, runId: string,
  submitRequestId: string, prior?: SubmitClaim,
): Promise<InviteDecision | undefined> {
  const state = await readState(userId, cid);
  const previous = state.pending_collaboration_invite;
  const previousMessageId = state.latest_user_recipient_intent?.messageId ?? null;
  const request = parsePersonalCollaborationIntent(text);
  const pending = !request && previous?.ownerId === ownerId ? previous : undefined;
  let follow = pending && parsePendingInviteFollowUp(text, pending.status === 'awaiting_selection');
  const bare = pending?.status === 'awaiting_name' && !follow && !/^[「『“"‘']/u.test(text.trim())
    ? collaborationTarget(text.trim()) : undefined;
  if (bare) follow = { kind: 'clarify', target: bare };
  const frozen = prior?.invite;
  if (!request && !follow && !frozen) return;
  const conversation = readConversationSourceSync(userId, cid);
  const spaceId = conversation?.space_id || null;
  const changed = () => new Error(t('chat.invite_changed'));
  if (conversation?.personal_bot_agent_id !== ownerId || pending && pending.spaceId !== spaceId) throw changed();
  const account = captureSessionAccountGuard(userId);
  const scope = captureConversationSourceScopeGuard(userId, conversation);
  const assertScope = () => { account(); scope(); };
  const consumption = { submitRequestId, deliveryRunId: runId };
  if (frozen && (prior.route_decision?.owner_agent_id !== ownerId || frozen.origin.spaceId !== spaceId
    || Date.parse(frozen.origin.expiresAt) <= Date.now() || previousMessageId !== frozen.previousMessageId
    || !isDeepStrictEqual(previous, frozen.update.previous))) throw changed();
  const source = pending && await readWaitingRequest(userId, cid, pending, frozen ? consumption : undefined);
  if (source === 'superseded') {
    if (frozen) throw changed();
    return;
  }
  if (pending && !source) throw changed();
  if (frozen && prior.invite_notice) {
    return { kind: 'notice', reply: prior.invite_notice, previousMessageId, origin: frozen.origin, update: frozen.update, assertScope };
  }
  const createdAt = pending?.createdAt ?? nowIso();
  const origin: CollaborationInviteOrigin = {
    inviteId: pending?.inviteId ?? 'invite_' + messageId, spaceId, createdAt,
    sourceMessageId: pending?.sourceMessageId ?? messageId, sourceRunId: pending?.sourceRunId ?? runId,
    expiresAt: pending?.expiresAt ?? new Date(Date.parse(createdAt) + INVITE_TTL_MS).toISOString(),
    ...(pending?.resourceFingerprint ? { resourceFingerprint: pending.resourceFingerprint } : {}),
  };
  const notice = (reply: string, next?: PendingCollaborationInvite, reason?: CollaborationInviteUpdate['reason']): InviteDecision => ({
    kind: 'notice', reply, previousMessageId, origin, assertScope,
    update: { ...(previous ? { previous } : {}), ...(next ? { next: { ...next, promptMessageId: messageId } } : {}),
      ...(pending && reason ? { reason } : {}) },
  });
  const refused = (row?: PersonalCollaborationCandidate) => notice(unavailable(row), undefined, 'invite_unavailable');
  if (follow?.kind === 'cancel') return notice(t('chat.invite_cancelled'), undefined, 'invite_cancelled');
  if (pending?.status === 'awaiting_name' && follow?.kind === 'confirm') return notice(t('chat.invite_name'), pending);
  if (pending && source && (follow?.kind === 'confirm' || follow?.kind === 'select')) {
    // Resolve ambiguity before consulting today's catalog. Deletion cannot
    // make an ambiguous spelling unique or transfer a numbered slot.
    const options = pending.candidates;
    let index = 0;
    if (pending.status === 'awaiting_selection') {
      const choice = follow.kind === 'select' ? follow.value : '';
      const exact = options.filter(row => normalizeCollaborationName(row.name) === choice);
      const named = exact.length ? exact : options.filter(row => normalizeCollaborationName(row.name).toLowerCase() === choice.toLowerCase());
      index = /^[1-9]\d*$/u.test(choice) ? Number(choice) - 1
        : named.length === 1 ? options.indexOf(named[0]) : -1;
      if (!Number.isSafeInteger(index) || index < 0 || index >= options.length) {
        if (choice && !named.length && !/^\d+$/u.test(choice)) return;
        const rows = await listPersonalCollaborationCandidates(userId, cid, ownerId, spaceId);
        const offered = options.map(o => rows.find(r => r.agentId === o.agentId && r.name === o.name));
        if (!offered.every((row): row is PersonalCollaborationCandidate => !!row?.selectable)) return refused();
        return notice(selectionPrompt(offered), pending);
      }
    }
    const selected = options[index];
    let current: PersonalCollaborationCandidate | undefined;
    if (follow.kind === 'select' && !/^[1-9]\d*$/u.test(follow.value)) {
      // A name can become ambiguous even while the selected id still exists.
      // A numeric slot or a yes/no confirmation already names an exact id.
      const rows = await listPersonalCollaborationCandidates(userId, cid, ownerId, spaceId);
      const exact = rows.filter(row => normalizeCollaborationName(row.name) === follow.value && row.selectable);
      if (exact.length > 1 || exact.length === 1 && exact[0].agentId !== selected.agentId) return refused();
      current = rows.find(row => row.agentId === selected.agentId);
    } else {
      current = await personalCollaborationCandidate(userId, cid, ownerId, spaceId, selected.agentId);
    }
    if (!current?.selectable || current.name !== selected.name) return refused(current?.selectable ? undefined : current);
    const ids = [selected.agentId];
    let selection: PersonalBotCollaboration | null;
    try {
      selection = await resolvePersonalBotCollaboration(userId, cid, ownerId, ids, ids);
    } catch {
      assertScope();
      return refused(await personalCollaborationCandidate(userId, cid, ownerId, spaceId, selected.agentId));
    }
    if (!selection) return refused();
    assertScope();
    return { kind: 'delivery', selection, source, origin: { ...origin, selectedName: selected.name, submitRequestId }, assertScope,
      previousMessageId, consumption, update: { previous: pending, reason: 'invite_confirmed' } };
  }

  const target = request ?? (follow?.kind === 'clarify' ? follow.target : undefined);
  if (!target) return refused();
  const candidates = await listPersonalCollaborationCandidates(userId, cid, ownerId, spaceId);
  const found = matches(candidates, target);
  if (bare && !found.length) return;
  const selectable = found.filter(row => row.selectable);
  if (found.length && !selectable.length) return refused(found[0]);
  const next: PendingCollaborationInvite = {
    ...origin, ownerId, originalText: pending?.originalText ?? text, rawQuery: target.rawTarget, promptMessageId: messageId,
    candidates: selectable.map(({ agentId, name }) => ({ agentId, name })),
    status: !selectable.length ? 'awaiting_name' : selectable.length === 1 ? 'awaiting_confirmation' : 'awaiting_selection',
  };
  if (!selectable.length) return notice(t('chat.invite_name'), next);
  return notice(selectable.length === 1 ? t('chat.invite_confirm', { name: selectable[0].displayName || t('chat.invite_unnamed') })
    : selectionPrompt(selectable), next);
}

/** Under the conversation submit lock, before any roster mutation. */
export async function assertInviteDecisionCurrent(userId: string, cid: string, invite: InviteDecision) {
  const expected = invite.update.previous;
  const state = await readState(userId, cid);
  if (!isDeepStrictEqual(state.pending_collaboration_invite, expected)
    || (state.latest_user_recipient_intent?.messageId ?? null) !== invite.previousMessageId
    || Date.parse(invite.origin.expiresAt) <= Date.now()) throw new Error(t('chat.invite_changed'));
  if (expected && expected.inviteId === invite.origin.inviteId) {
    const source = await readWaitingRequest(userId, cid, expected, invite.consumption);
    if (!source || source === 'superseded' || invite.kind === 'delivery' && !isDeepStrictEqual(source, invite.source)) {
      throw new Error(t('chat.invite_changed'));
    }
  }
  invite.assertScope();
}
