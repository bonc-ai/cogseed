import { t } from '../../i18n';
import { genId12, nowIso } from '../../storage';
import { fileEditLock } from '../../util/locks';
import { readConversationSourceSync } from '../chats';
import { cogSeedRequestFingerprint } from '../cogseed_backend/request-fingerprint';
import { detectSequentialIntent } from './member_scope';
import { groupCandidates, routeGroupMessage } from './message-routing';
import { readMembers } from './state';
import {
  _loadClaimedMessage, _readSubmitClaimForSubmit, _stableSubmitId, _writeSubmitClaim,
  type SubmitClaim,
} from './submit-claims';
import { freezeSubmissionRoute } from './submission-decision';

function requireSelection(): never {
  throw new Error(t('errors.choose_group_recipient'));
}

// A re-invited member may have the same ID but a different authorization.
export async function groupRouteScope(userId: string, cid: string) {
  const source = readConversationSourceSync(userId, cid);
  if (source?.kind !== 'group' || source.deleted_at || !source.space_id) requireSelection();
  const scopes = source.group_parent_id ? [cid, source.group_parent_id] : [cid];
  const memberships = await Promise.all(scopes.map(async id => {
    const roster = await readMembers(userId, id);
    return roster.actors.filter(actor => actor.kind === 'agent').map(actor => [actor.id, actor.joined_at]);
  }));
  return cogSeedRequestFingerprint('submit', { scopes, memberships, space: source.space_id });
}


interface RouteRequest {
  userId: string;
  cid: string;
  submitRequestId: string;
  payloadHash: string;
  lockFile: string;
  text: string;
  assertCurrent: () => boolean;
  assertTitleAccount: () => void;
}

/** Entered only for a group request eligible for automatic selection. Keep the
 * model outside the lock. A started claim without a result is never retried. */
export async function selectDurableGroupRoute(
  userId: string, request: RouteRequest, members: string[], excludeFromLearning: boolean,
): Promise<string[]> {
  const { cid, submitRequestId: requestId, payloadHash, text } = request;
  const lock = fileEditLock(request.lockFile);
  const identity = { uid: userId, cid, request_id: requestId };
  const check = () => {
    request.assertTitleAccount();
    return request.assertCurrent();
  };
  const read = async () => {
    const claim = await _readSubmitClaimForSubmit(userId, cid, requestId);
    if (claim && claim.payload_hash !== payloadHash) throw new Error('submit request ID payload conflict');
    check();
    return claim;
  };
  const write = (claim: SubmitClaim) => _writeSubmitClaim(userId, cid, requestId, claim, check);
  const held = await lock.runExclusive(async () => {
    let claim = await read();
    const scope = await groupRouteScope(userId, cid);
    if (claim && claim.route_decision?.state !== 'pending') {
      const decision = claim.route_decision;
      if (decision?.state === 'started' || decision?.scope_version && scope !== decision.scope_version) requireSelection();
      // A legacy receipt can be recovered only from its own durable user message.
      const original = decision ? undefined : await _loadClaimedMessage(userId, cid, claim.message_id);
      const ids = decision?.recipients ?? (original?.run_id === claim.run_id && !original.deleted_at
        && !original.deleted_by_user && original.action_request_id === requestId ? original.to : []);
      if (!ids.length) requireSelection();
      return { selected: await routeGroupMessage(userId, cid, text, ids, members) };
    }
    const candidates = await groupCandidates(userId, cid);
    if (!candidates.length || members.some(id => !candidates.some(agent => agent.agent_id === id))) requireSelection();
    if (!claim) {
      claim = {
        version: 1, request_id: requestId, payload_hash: payloadHash, state: 'preparing',
        updated_at: nowIso(), run_id: _stableSubmitId('run_', identity), message_id: _stableSubmitId('msg_', identity),
        recipient_ids: [], dispatch_turn_ids: {}, route_decision: { state: 'pending' },
        ...(excludeFromLearning ? { task_learning_deny: true } : {}),
      };
      await write(claim);
    }
    const started = { state: 'started' as const, generation: `route_${genId12()}`, started_at: nowIso() };
    await write({ ...claim, updated_at: started.started_at, route_decision: started });
    return { started, scope };
  });
  if (held.selected) return held.selected;
  const result = await routeGroupMessage(userId, cid, text, [], members, true);
  return lock.runExclusive(async () => {
    const claim = await read();
    if (!claim || claim.state !== 'preparing' || claim.route_decision?.state !== 'started'
      || claim.route_decision.generation !== held.started.generation
      || await groupRouteScope(userId, cid) !== held.scope) requireSelection();
    const ids = await routeGroupMessage(userId, cid, text, result, members);
    const decision = freezeSubmissionRoute(payloadHash, ids, detectSequentialIntent(text), undefined, held.scope, held.started);
    const turns = Object.fromEntries(ids.map(id => [
      id, _stableSubmitId('turn-submit-', { ...identity, recipient_id: id }),
    ]));
    await write({ ...claim, route_decision: decision, dispatch_turn_ids: turns, updated_at: nowIso() });
    return ids;
  });
}
