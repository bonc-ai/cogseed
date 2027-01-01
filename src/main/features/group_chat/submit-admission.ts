/**
 * B1 initial submission admission (payload identity, source validation, request
 * recovery and the request-scoped write closure). This module owns the lock-
 * protected "before selection" half of submit idempotency; route selection
 * lives in submission-route.ts and the caller still owns orchestration.
 */
import { decodeSubmission } from './router';
import { t } from '../../i18n';
import { readJsonl, genId12, nowIso, safeId } from '../../storage';
import { fileEditLock } from '../../util/locks';
import { mainJsonlFile } from './message-revisions';
import { confirmedFormAttachments, sameFormValues } from './form-continuation';
import {
  _loadClaimedMessage, _readSubmitClaimForSubmit, _recoverPersistedSubmit,
  _submitConversationLockFile, _writeSubmitClaim, recoverInviteSubmit, type SubmitClaim,
} from './submit-claims';
import { submitPayloadFingerprint } from './submit-payload';
import type { SendInput } from './index';
import type { GroupMessage } from './visibility';

export async function admitSubmission(
  input: SendInput,
) {
  const { userId, cid, text, model_text, attachments, use_selections, references, recall_projection_card, kstar_review_card, p3394_envelope } = input;
  if (input.exclude_from_learning !== undefined && typeof input.exclude_from_learning !== 'boolean') return { ready: false as const, result: {ok:false,error:'invalid task learning choice'} };
  if (!safeId(cid)) return { ready: false as const, result: { ok: false, error: 'invalid cid' } };
  if (!text || !text.trim()) return { ready: false as const, result: { ok: false, error: 'empty message' } };
  const assertTitleAccount = (await import('../../model/core-agent/session-store')).captureSessionAccountGuard(userId);
  let confirmedFormSource: GroupMessage | undefined;
  let formRequestId: string | undefined;
  let unboundReservedFormKey = false;
  const decodedForm = decodeSubmission(text);
  // form_* belongs to a persisted host confirmation, even when the incoming
  // body has no submission tag. Never let unrelated input claim that identity
  // first (including a guessed future form key before confirmation).
  const reservedFormKey = input.submit_request_id?.startsWith('form_') === true;
  if (decodedForm || reservedFormKey) {
    const rows = await readJsonl<GroupMessage>(mainJsonlFile(userId, cid), 100_000);
    const reservedSource = reservedFormKey ? rows.find(row => !row.deleted_at && !row.dispatch
      && row.from === row.form?.agent_id && row.form?.submitted === true
      && row.form.submit_request_id === input.submit_request_id && row.form.submission_text) : undefined;
    unboundReservedFormKey = reservedFormKey && !reservedSource;
    const source = reservedSource || (decodedForm ? rows.find(row => !row.deleted_at && row.from === decodedForm.agent_id
      && row.form?.form_id === decodedForm.form_id && row.form.agent_id === decodedForm.agent_id) : undefined);
    if (source?.native_form_owner && !source.form?.submitted) return { ready: false as const, result: {ok:false,error:'native form is not confirmed'} };
    if (source?.form?.submit_request_id && source.form.submission_text) {
      if (!decodedForm || decodedForm.form_id !== source.form.form_id || decodedForm.agent_id !== source.form.agent_id
        || !source.form.submitted || source.form.submission_text !== text
        || !sameFormValues(source.form.values, decodedForm.values)
        || input.submit_request_id && input.submit_request_id !== source.form.submit_request_id) {
        return { ready: false as const, result: { ok: false, error: 'confirmed form submission conflict' } };
      }
      if (model_text || input.recipient_agent_id !== source.form.agent_id
        || !sameFormValues(attachments || [], confirmedFormAttachments(source.form))
        || references?.length || use_selections?.length || recall_projection_card || kstar_review_card || p3394_envelope) {
        return { ready: false as const, result: { ok: false, error: 'confirmed form submission conflict' } };
      }
      confirmedFormSource = source;
      formRequestId = source.form.submit_request_id;
    }
  }
  const submitRequestId = formRequestId || input.submit_request_id || `submit_${genId12()}`;
  if (!safeId(submitRequestId)) return { ready: false as const, result: { ok: false, error: 'invalid submit request id' } };
  let directFormFence: (()=>boolean) | undefined;
  let routineFence: (() => boolean) | undefined;
  let routineOrigin: import('./run_store').RoutineSubmissionOrigin | undefined;
  let nativeAccepted = false;
  let routineAccount: (() => void) | undefined;
  const assertCurrent = () => {
    if(nativeAccepted){
      routineAccount?.();
      if (input.personalThreadContinuation && input.isCurrent && !input.isCurrent()) throw new Error('form continuation authority changed');
      return true;
    }
    if (input.isCurrent && !input.isCurrent()) throw new Error('routine authority changed');
    if (routineFence && !routineFence()) throw new Error('routine authority changed');
    if (directFormFence && !directFormFence()) throw new Error('native form authority changed');
    return true;
  };
  const writeClaim = (claim: SubmitClaim) => _writeSubmitClaim(userId, cid, submitRequestId, claim,
    input.isCurrent ? assertCurrent : undefined);
  const refreshRoutineFence = async () => {
    if (input.routineSubmission) {
      if (!input.isCurrent || input.recipient_agent_id || input.recipient_origin || input.member_agent_ids?.length
        || input.mention_agent_ids?.length || input.references?.length || input.model_text || input.execution_config
        || input.execution_configs || input.use_selections?.length || decodedForm || reservedFormKey
        || recall_projection_card || kstar_review_card || p3394_envelope)
        throw new Error('routine submission route conflict');
      routineAccount ||= (await import('../../model/core-agent/session-store')).captureSessionAccountGuard(userId);
      const captured = await (await import('../personal_bot_routine_dispatch')).capturePersonalBotRoutineSubmission(
        userId,cid,submitRequestId,text,input.routineSubmission);
      routineFence=captured.isCurrent;routineOrigin=captured.origin;
    }
    assertCurrent();
  };
  const acceptanceReceipt = {
    accepted: true as const,
    cid,
    submit_request_id: submitRequestId,
  };
  const payloadHash = submitPayloadFingerprint(input);
  const identity = { uid: userId, cid, request_id: submitRequestId };
  const lockFile = _submitConversationLockFile(userId, cid);
  let priorDecision: SubmitClaim['route_decision'];
  let priorInvite: SubmitClaim | undefined;
  try {
    const accepted = await fileEditLock(lockFile).runExclusive(async () => {
      const claim = await _readSubmitClaimForSubmit(userId, cid, submitRequestId);
      // A concurrent retry of the same accepted request is an idempotent
      // receipt read. Its original host proof may already observe the durable
      // claim/message writes made by the first sender, so requiring that old
      // read proof again would reject a valid replay as stale.
      if (!input.routineSubmission && claim?.state === 'accepted' && claim.payload_hash === payloadHash) {
        const original = await _loadClaimedMessage(userId, cid, claim.message_id);
        // An accepted host claim can survive a process crash after the native
        // form's terminal result reached the message log but before receipt
        // accounting and the owner continuation were admitted. Re-run the
        // durable result recovery on an idempotent replay. It is read-only
        // when no terminal result exists and remains guarded by the claim
        // lock, so ordinary concurrent replays keep their original receipt.
        if (original && decodeSubmission(original.text)) {
          await (await import('./bus')).recoverNativeFormResult(userId, cid, claim.run_id, claim.request_id);
        }
        return { ok: true as const, ...(original ? { msg: original } : {}) };
      }
      if(input.routineSubmission && claim){
        if(claim.payload_hash!==payloadHash)return {ok:false as const,error:'submit request ID payload conflict'};
        if(claim.state!=='accepted')return {ok:false as const,error:'routine submission awaiting reconciliation'};
        const valid=await (await import('../personal_bot_routine_dispatch')).validatePersonalBotRoutineReplay(userId,cid,submitRequestId,text,input.routineSubmission);
        const original=await _loadClaimedMessage(userId,cid,claim.message_id);
        return valid&&original?{ok:true as const,msg:original}:{ok:false as const,error:'routine receipt unavailable'};
      }
      await refreshRoutineFence();
      // Old accepted non-form form_* identities remain read-only receipts.
      // An unbound/future identity may never create or recover executable work.
      if (unboundReservedFormKey && claim?.state !== 'accepted') {
        return { ok: false as const, error: 'reserved form submit request id has no confirmed intent' };
      }
      if (!claim) return null;
      if (claim.payload_hash !== payloadHash) {
        return { ok: false as const, error: 'submit request ID payload conflict' };
      }
      priorDecision = claim.route_decision;
      if (priorDecision?.scope_version?.startsWith('invite_msg_')) priorInvite = claim;
      const original = await _loadClaimedMessage(userId, cid, claim.message_id);
      assertCurrent();
      if (input.routineSubmission) return claim.state === 'accepted' && original
        ? {ok:true as const,msg:original} : {ok:false as const,error:'routine submission awaiting reconciliation'};
      if (claim.state !== 'accepted') {
        // An invitation may already have been consumed before the receipt
        // write. Recover only the frozen message, never reinterpret "yes".
        if (priorInvite) {
          if (!claim.invite) throw new Error(t('chat.invite_changed'));
          if (!original) return null;
          await recoverInviteSubmit(userId, cid, claim, original, () => { assertTitleAccount(); return assertCurrent(); });
          await writeClaim({ ...claim, invite_notice: undefined, invite: undefined, state: 'accepted',
            recipient_ids: original.to.slice(), updated_at: nowIso() });
          return { ok: true as const, msg: original };
        }
        // A form continuation may finish before a crashed submit claim is
        // acknowledged. Recover its already-authorized durable message before
        // the live waiting-form check (the successful reply cleared that wait).
        if (!original || (!original.member_snapshot?.personal_bot_owner_id && !formRequestId) || original.run_id !== claim.run_id
          || !decodeSubmission(original.text)) return null;
        const run = await (await import('./run_store')).readRun(userId, cid, claim.run_id);
        if (!run || run.status === 'stopped' || run.actors.some(actor => original.to.includes(actor.agent_id)
          && (actor.terminal === 'stopped' || actor.terminal === 'removed'))) {
          return { ok: false as const, error: 'form continuation is no longer waiting' };
        }
        await _recoverPersistedSubmit(userId, cid, claim, original, input.personalThreadContinuation
          ? { isCurrent: assertCurrent, groupFormTaskOwner: input.groupFormTaskOwner } : undefined);
        await writeClaim({ ...claim, retired_invite: undefined, state: 'accepted',
          recipient_ids: original.to.slice(), updated_at: nowIso() });
      }
      if (original && decodeSubmission(original.text)) {
        await (await import('./bus')).recoverNativeFormResult(userId,cid,claim.run_id,claim.request_id);
      }
      return { ok: true as const, ...(original ? { msg: original } : {}) };
    });
    if (accepted) return { ready: false as const, result: accepted.ok ? { ...accepted, ...acceptanceReceipt } : accepted };
  } catch (err) {
    return { ready: false as const, result: { ok: false, error: priorInvite ? t('chat.invite_changed') : (err as Error).message } };
  }
  return {
    ready: true as const, priorInvite, confirmedFormSource, userId, cid, p3394_envelope, model_text,
    recall_projection_card, kstar_review_card, text, submitRequestId, identity, attachments,
    references, use_selections, decodedForm, reservedFormKey, lockFile, payloadHash,
    refreshRoutineFence, assertCurrent, writeClaim, routineFence, assertTitleAccount, priorDecision,
    acceptanceReceipt,
    get directFormFence() { return directFormFence; },
    set directFormFence(value: typeof directFormFence) { directFormFence = value; },
    get routineAccount() { return routineAccount; },
    set routineAccount(value: typeof routineAccount) { routineAccount = value; },
    get routineOrigin() { return routineOrigin; },
    get nativeAccepted() { return nativeAccepted; },
    set nativeAccepted(value: typeof nativeAccepted) { nativeAccepted = value; },
  };
}
