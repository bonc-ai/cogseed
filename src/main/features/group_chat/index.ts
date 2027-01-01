/**
 * Group-chat facade — IPC layer talks only to this module.
 *
 * Responsibilities:
 *   - Send a user message (router @ + bus enqueue + UI event stream)
 *   - Subscribe to event stream (single async generator IPC handler)
 *   - List members / read plan / mark form submitted
 *   - Abort group + drop on conv delete
 */

import * as fs from 'node:fs';

import { conversationLayout } from '../../util/project-layout';
import { readJsonl, rewriteJsonlLine, nowIso, safeId } from '../../storage';
import { createLogger } from '../../logger';
import { t } from '../../i18n';
import { logErrorRef } from '../../util/log-redact';
import { isOriginalFormWaiting, sameFormValues } from './form-continuation';
import { fileEditLock } from '../../util/locks';
import { cogSeedRequestFingerprint } from '../cogseed_backend/request-fingerprint';

import { COMMANDER_ID, USER_ID, RESERVED_IDS, readMembers, readState, seedReservedActors, purgeGroupDir, resetConversationRoutingState } from './state';
import { abort as busAbort, dropConv as busDropConv, enqueue, subscribe, reconcileMemberRun as reconcileRun, type GroupEvent, type AbortRunOptions } from './bus';
import { clearActiveCollaborationState } from './collaboration';

import type { GroupMessage } from './visibility';
import {
  type ChatFormPayload, encodeSubmission, buildMention,
} from './router';
import type { MarketplaceInstallRequest } from './visibility';
import * as marketplace from '../marketplace';
import {
  mainJsonlFile,
  _rollbackTombstones,
  _ensureWritableConversationMessageFile,
  _tombstoneMessagesEverywhere,
  _resetConversationModelSessions,
  _retitleAfterFirstUserMessageEdit,
} from './message-revisions';
import { _validateAgentIdList, _validateExecutionConfigMapForSources, _executionSourceCapabilities } from './execution-config';
export { resolveMarketplaceInstallRequest } from './marketplace-confirmation';

export { submitPayloadForFingerprint, submitPayloadFingerprint, type SubmitPayloadFingerprintInput } from './submit-payload';
import {
  _submitPersistenceHooksForTest,
  _loadClaimedMessage,
  _submitConversationLockFile,
  _stableSubmitId,
  _readSubmitClaimStrict,
  _readSubmitClaimForSubmit,
  _recoverPersistedSubmit,
} from './submit-claims';
export { mainJsonlFile, readMessages } from './message-revisions';
export {
  _validatedExecutionConfig,
  _validatedExecutionConfigMap,
  type ExecutionSourceCapability,
  _validateExecutionConfigMapForSources,
  _executionSourceCapabilities,
  _normalizeRunSourceConfigs,
} from './execution-config';
export {
  type SubmitClaim,
  _setSubmitPersistenceHooksForTest,
  _normSubmitClaim,
  _readSubmitClaim,
  _writeSubmitClaim,
  _clearSubmitClaim,
  _readSubmitClaimStrict,
} from './submit-claims';
export {
  type FailedTurnRetryMode,
  type ResolveFailedTurnRetryInput,
  type RetryFailedTurnInput,
  type ResolvedFailedTurnRetry,
  resolveFailedTurnRetry,
  retryFailedTurn,
} from './turn-retry';
export { retryRun } from './run-retry';


/** Re-export so the IPC layer can poll the bus's true quiescent state on
 *  every state_changed event — the on-disk state.json briefly shows 'idle'
 *  in the microtask gap between turns; the bus's in-memory queues are the
 *  authoritative source. */
export { isQuiescent as busIsQuiescent } from './bus';

/** Re-export so the IPC stream layer can synthesise a final idle
 *  `state_changed` snapshot before closing a stream (safety fuse in
 *  ipc/index.ts). The renderer clears its "replying" flag only on a
 *  non-running snapshot; if the stream closes first, the UI stays stuck
 *  in replying mode and queued messages never drain. */
export { readState };
export { reconcileRun };

import { runtimeStatus } from './runtime-status';
export {
  reviewCollaborationGate,
  listCollaborationConflicts,
  resolveCollaborationConflict,
  resolveCollaborationConflictForActor,
  runtimeStatus,
} from './runtime-status';

/** Re-export so the IPC layer can subscribe to the bus BEFORE calling
 *  send(). enqueue wakes the recipient worker synchronously, which then
 *  starts emitting events on the same microtask cycle as send's return —
 *  if subscribe runs after send, those first events are lost. */
export { subscribe as subscribeBus } from './bus';

const log = createLogger('group_chat.facade');

// ── Send (from human) ────────────────────────────────────────────────────


export async function sendCommanderMessage(
  input: { userId: string; cid: string; text: string; recall_projection_card?: { projectionId: string; authorization?: string; presentation?: 'sidecar' } },
): Promise<{ ok: boolean; msg?: GroupMessage; error?: string }> {
  const { userId, cid, text, recall_projection_card } = input;
  if (!safeId(cid)) return { ok: false, error: 'invalid cid' };
  if (!text || !text.trim()) return { ok: false, error: 'empty message' };
  await seedReservedActors(userId, cid);
  try {
    const msg = await enqueue({
      uid: userId,
      cid,
      fromActorId: COMMANDER_ID,
      forceTo: [USER_ID],
      text,
      ...(recall_projection_card ? { recall_projection_card } : {}),
    });
    return { ok: true, msg };
  } catch (err) {
    log.error(`commander send failed user=${userId} cid=${cid}: ${(err as Error).message}`);
    return { ok: false, error: (err as Error).message };
  }
}

import { send, sendSubmission } from './submission-flow';
export { send };
export type { SendInput } from './submission-flow';

interface ReplaceUserMessageInput {
  userId: string;
  cid: string;
  messageId: string;
  text: string;
}

/**
 * Replace one persisted user message and discard its downstream conversation
 * branch. This application has a linear transcript, not branch storage: the
 * selected record and all later records become tombstones, then the edited
 * text enters the ordinary bus pipeline as a fresh user message.
 *
 * Attachments, explicit skill/connector selections, and resolved reference
 * snapshots belong to the original user request and are retained. The edited
 * text is deliberately the new model text; host-only `model_text` from a
 * form replay must never survive a manual user rewrite.
 */
export async function replaceUserMessage(
  input: ReplaceUserMessageInput,
): Promise<{ ok: boolean; msg?: GroupMessage; error?: string }> {
  const { userId, cid, messageId } = input;
  const text = String(input.text || '').trim();
  if (!safeId(cid) || !safeId(messageId) || !text) {
    return { ok: false, error: t('errors.message_edit_invalid_target') };
  }

  const runtime = await runtimeStatus(userId, cid);
  if (runtime.processing) return { ok: false, error: t('errors.message_edit_running') };

  let file: string;
  try {
    file = await _ensureWritableConversationMessageFile(userId, cid);
  } catch (err) {
    log.warn('message edit legacy history promotion failed', { cid, error: logErrorRef(err) });
    return { ok: false, error: t('errors.message_edit_sync_failed') };
  }
  const rows = await readJsonl<GroupMessage>(file, 100_000);
  const targetIndex = rows.findIndex((row) => row.id === messageId && !row.deleted_at);
  if (targetIndex < 0) return { ok: false, error: t('errors.message_edit_invalid_target') };
  const target = rows[targetIndex];
  if (target.from !== USER_ID || target.dispatch) {
    return { ok: false, error: t('errors.message_edit_invalid_target') };
  }

  const originalRecipients = Array.isArray(target.to) ? target.to : [];
  const originalAgentCandidate = originalRecipients.find((recipientId) =>
    safeId(recipientId) && !RESERVED_IDS.has(recipientId),
  );
  let originalAgentRecipient = '';
  if (originalAgentCandidate) {
    try {
      const agents = await import('../agents');
      const { isAgentEnabled } = await import('../component_enabled');
      if (isAgentEnabled(userId, originalAgentCandidate)
        && await agents.getAgentForChatDispatch(userId, originalAgentCandidate)) {
        originalAgentRecipient = originalAgentCandidate;
      }
    } catch (err) {
      log.warn('message edit original Agent lookup failed', { cid, error: logErrorRef(err) });
    }
  }

  const tailIds = new Set(rows.slice(targetIndex)
    .filter((row) => !row.deleted_at && safeId(row.id))
    .map((row) => row.id));
  if (!tailIds.has(messageId)) return { ok: false, error: t('errors.message_edit_invalid_target') };

  try {
    await seedReservedActors(userId, cid);
  } catch (err) {
    log.warn('message edit preparation failed', { cid, error: logErrorRef(err) });
    return { ok: false, error: t('errors.message_edit_prepare_failed') };
  }

  const tombstoned = await _tombstoneMessagesEverywhere(userId, cid, tailIds, nowIso(), file);
  if (tombstoned.ok === false) {
    log.error('message edit history rewrite failed', { cid, error: tombstoned.error });
    return { ok: false, error: t('errors.message_edit_sync_failed') };
  }

  try {
    await _resetConversationModelSessions(userId, cid);
    await resetConversationRoutingState(userId, cid);
    await clearActiveCollaborationState(userId, cid);
  } catch (err) {
    try { await _rollbackTombstones(tombstoned.revisions); }
    catch (rollbackError) {
      log.error('message edit preparation rollback failed', { cid, error: logErrorRef(rollbackError) });
    }
    log.warn('message edit preparation failed', { cid, error: logErrorRef(err) });
    return { ok: false, error: t('errors.message_edit_prepare_failed') };
  }

  try {
    // A Commander edit is a new user submission. Use the existing owning
    // submit/Run snapshot path before Main can declare nested SDK calls; a
    // parent-bearing external call must never fall back to a flat legacy route.
    const commanderEdit = !!target.member_snapshot?.personal_bot_root || !!target.member_snapshot?.direct_delivery
      || !originalAgentRecipient && (originalRecipients.includes(COMMANDER_ID) || !!originalAgentCandidate);
    const inherited = {
      text,
      ...(target.attachments?.length ? { attachments: target.attachments.slice() } : {}),
      ...(target.use_selections?.length ? { use_selections: target.use_selections.slice() } : {}),
      ...(target.references?.length ? { references: target.references.slice() } : {}),
    };
    let msg: GroupMessage | undefined;
    if (commanderEdit) {
      const members = await readMembers(userId, cid);
      const personalRun = target.member_snapshot?.personal_bot_owner_id && target.run_id
        ? await (await import('./run_store')).readRun(userId, cid, target.run_id) : null;
      if (target.member_snapshot?.personal_bot_owner_id) {
        const snapshot = target.member_snapshot, frozen = personalRun?.input_snapshot;
        if (!frozen || frozen.personal_bot_owner_id !== snapshot.personal_bot_owner_id
          || !frozen.personal_bot_root && !frozen.mention_agent_ids.some(id => id !== frozen.personal_bot_owner_id && !RESERVED_IDS.has(id))
          || (['member_agent_ids','mention_agent_ids','external_agent_ids'] as const).some(key => JSON.stringify(snapshot[key] || []) !== JSON.stringify(frozen[key]))
          || JSON.stringify(snapshot.execution_configs) !== JSON.stringify(frozen.source_configs)) throw new Error('personal collaboration edit snapshot unavailable');
        // A personal collaboration returns through its ORIGINAL bound owner
        // and structured pointed scope. Current binding/Agent/space authority
        // must hold; an edit cannot retarget owner or re-add removed members.
        const account = (await import('../../model/core-agent/session-store')).captureSessionAccountGuard(userId);
        const access = await (await import('../personal_bot_collaboration')).capturePersonalBotCollaborationAccess(userId, cid, personalRun!, frozen.mention_agent_ids);
        const currentMembers = await readMembers(userId, cid);
        if (frozen.mention_agent_ids.some(id => !currentMembers.actors.some(a => a.kind === 'agent' && a.id === id))) throw new Error('personal collaboration edit member removed');
        account();access();
      }
      const submitted = await sendSubmission({
        userId, cid, ...inherited,
        ...(personalRun ? {
          recipient_agent_id: personalRun.input_snapshot.personal_bot_owner_id!,
          member_agent_ids: personalRun.input_snapshot.member_agent_ids,
          mention_agent_ids: personalRun.input_snapshot.mention_agent_ids,
          ...(personalRun.input_snapshot.source_configs ? { execution_configs: personalRun.input_snapshot.source_configs } : {}),
        } : target.member_snapshot?.direct_delivery ? {
          member_agent_ids: target.member_snapshot.member_agent_ids,
          mention_agent_ids: target.member_snapshot.mention_agent_ids,
          execution_configs: target.member_snapshot.execution_configs,
        } : {
          recipient_agent_id: COMMANDER_ID, recipient_origin: 'user_selection' as const,
          member_agent_ids: target.member_snapshot?.member_agent_ids || members.actors.filter(a => a.kind === 'agent').map(a => a.id),
          ...(target.member_snapshot?.execution_configs ? { execution_configs: target.member_snapshot.execution_configs } : {}),
        }),
      }, false);
      if (!submitted.ok) throw new Error(submitted.error || 'message edit submit failed');
      msg = submitted.msg;
    } else {
      msg = await enqueue({
        uid: userId, cid, fromActorId: USER_ID, ...inherited,
        ...(originalAgentRecipient ? {
          forceTo: [originalAgentRecipient],
          userRoute: { agentId: originalAgentRecipient, origin: 'message_edit' as const },
        } : {}),
      });
    }
    await _retitleAfterFirstUserMessageEdit(userId, cid, rows, targetIndex, text);
    log.info(`message-edited cid=${cid} invalidated=${tailIds.size} rewritten=${tombstoned.changed}`);
    return { ok: true, msg };
  } catch (err) {
    try { await _rollbackTombstones(tombstoned.revisions); }
    catch (rollbackError) {
      log.error('message edit enqueue rollback failed', { cid, error: logErrorRef(rollbackError) });
    }
    log.error('message edit replacement enqueue failed', { cid, error: logErrorRef(err) });
    return { ok: false, error: t('errors.message_edit_enqueue_failed') };
  }
}

export async function abort(
  userId: string,
  cid: string,
  options?: AbortRunOptions,
): Promise<{ ok: boolean }> {
  await busAbort(userId, cid, options);
  return { ok: true };
}

export async function dropConv(userId: string, cid: string): Promise<void> {
  await busDropConv(userId, cid);
  await purgeGroupDir(userId, cid);
}

// ── Members + plan ───────────────────────────────────────────────────────

export async function listMembers(
  userId: string,
  cid: string,
  projectIdHint?: string | null,
) {
  if (!safeId(cid)) return { ok: false, error: 'invalid cid', actors: [] };
  await seedReservedActors(userId, cid, projectIdHint);
  const m = await readMembers(userId, cid, projectIdHint);
  if ((await import('../chats')).readConversationSourceSync(userId, cid)?.kind === 'group') {
    const agents = await (await import('./message-routing')).groupCandidates(userId, cid);
    return { ok: true, actors: m.actors.filter(actor => actor.kind === 'agent' && agents.some(agent => agent.agent_id === actor.id)) };
  }
  // Enrich agent actors with the current `interactive` flag so the renderer
  // can decide on its own whether to auto-target the input box at this agent
  // when its plan step goes in_progress. Read from the live agent file each
  // call (no caching) — agents.ts maintains its own list cache so the read
  // is cheap, and "interactive follows the agent's current spec" is the
  // contract.
  const agentsFeat = await import('../agents');
  const enriched = await Promise.all(m.actors.filter(a => !a.task_only).map(async (a) => {
    if (a.kind !== 'agent') return a;
    try {
      const ag = await agentsFeat.getAgentForChatDispatch(userId, a.id);
      if (!agentsFeat.isAgentChatDispatchable(ag)) return null;
      return ag && ag.interactive === true ? { ...a, interactive: true } : a;
    } catch {
      return null;
    }
  }));
  return { ok: true, actors: enriched.filter((actor): actor is NonNullable<typeof actor> => actor !== null) };
}

// ── Streaming events ─────────────────────────────────────────────────────

export async function* streamEvents(
  userId: string, cid: string, opts: { abortSignal?: AbortSignal } = {},
): AsyncGenerator<GroupEvent | { type: 'done' }, void, unknown> {
  if (!safeId(cid)) {
    yield { type: 'done' };
    return;
  }

  // Subscribe FIRST — before any await — so events fired during the seed
  // (or any concurrent enqueue / worker activity) get buffered, not lost.
  // The earlier "await seedReservedActors → subscribe" order had a window
  // where the recipient worker could wake on the same microtask cycle as
  // a `groupChat.send(...)` caller and emit state_changed / process events
  // before the listener was attached.
  const buf: GroupEvent[] = [];
  let wake: (() => void) | null = null;
  let cancelled = false;

  const unsub = subscribe(userId, cid, (ev) => {
    buf.push(ev);
    const w = wake; wake = null; w?.();
  });

  const onAbort = () => { cancelled = true; const w = wake; wake = null; w?.(); };
  if (opts.abortSignal) {
    if (opts.abortSignal.aborted) cancelled = true;
    else opts.abortSignal.addEventListener('abort', onAbort, { once: true });
  }

  // Seed reserved actors AFTER subscribing — idempotent if `groupChat.send`
  // already ran it; safe if not (keeps `streamEvents` usable as a
  // standalone subscription channel from `groupChat.events` IPC).
  try { await seedReservedActors(userId, cid); }
  catch (err) { log.warn(`seed actors failed user=${userId} cid=${cid}: ${(err as Error).message}`); }

  try {
    while (!cancelled) {
      while (buf.length) {
        yield buf.shift()!;
      }
      if (cancelled) break;
      await new Promise<void>((resolve) => { wake = resolve; });
    }
  } finally {
    try { unsub(); } catch { /* ignore */ }
    if (opts.abortSignal) opts.abortSignal.removeEventListener?.('abort', onAbort);
    yield { type: 'done' };
  }
}

// ── Form submission ──────────────────────────────────────────────────────

interface MarkFormSubmittedInput {
  userId: string; cid: string; msgId: string;
  formId: string;
  values: Record<string, unknown>;
  /** Host-only fence for an explicitly selected original Task/Run. */
  isCurrent?: () => boolean;
}

/**
 * Mutate the message that owns this form (main jsonl + the agent's
 * visibility slice) to mark it submitted. Does **not** enqueue a follow-up
 * user→agent message — the renderer is responsible for replaying the
 * encoded submission through the normal send-stream pipeline so the UI
 * gets a user bubble + subscribes to the agent's reply stream. Doing both
 * here would either dispatch silently (no renderer subscription = lost
 * events) or double-enqueue (if renderer also sends).
 *
 * Returns the encoded submission text and the recipient actor id so the
 * renderer can fire the send without re-encoding client-side. Agent-owned
 * forms route back to that agent; user-owned plan forms route to `@user`
 * so the executor can close the user step without waking commander.
 */
export async function markFormSubmittedAndDispatch(
  input: MarkFormSubmittedInput,
): Promise<{ ok: boolean; error?: string; submission?: { text: string; agent_id: string; submit_request_id?: string; continuation_pending?: boolean } }> {
  if (!safeId(input.cid)) return { ok: false, error: 'invalid cid' };
  try {
    return await fileEditLock(_submitConversationLockFile(input.userId, input.cid)).runExclusive(() => confirmFormSubmission(input));
  } catch (error) { return { ok: false, error: (error as Error).message }; }
}

async function confirmFormSubmission(input: MarkFormSubmittedInput): Promise<{ ok: boolean; error?: string; submission?: { text: string; agent_id: string; submit_request_id?: string; continuation_pending?: boolean } }> {
  const { userId, cid, msgId, formId, values } = input;
  if (!safeId(cid)) return { ok: false, error: 'invalid cid' };
  const assertHostCurrent = () => {
    if (input.isCurrent && !input.isCurrent()) throw new Error('form continuation authority changed');
    return true;
  };
  assertHostCurrent();

  const file = mainJsonlFile(userId, cid);
  const all = await readJsonl<GroupMessage>(file, 100_000);
  const idx = all.findIndex((m) => m.id === msgId);
  if (idx < 0) return { ok: false, error: 'message not found' };
  const target = all[idx];
  if (!target.form || target.form.form_id !== formId) return { ok: false, error: 'form id mismatch' };

  const agentId = target.form.agent_id;
  if (target.native_form_owner) {
    try {
      const directForm: typeof import('../cogseed_backend/direct-native-form') = await import('../cogseed_backend/direct-native-form');
      directForm.assertDirectFormValues(target.form.fields, values);
    } catch (error) {
      return { ok: false, error: (error as Error).message };
    }
  }
  let continuationPending = false;
  if (target.run_id) {
    const run = await (await import('./run_store')).readRun(userId, cid, target.run_id);
    if (!run || run.status === 'stopped') return { ok: false, error: 'form run is no longer waiting' };
    if (run.input_snapshot.personal_bot_root || run.input_snapshot.direct_delivery) {
      try {
        const forms: typeof import('../cogseed_backend/direct-native-form') = await import('../cogseed_backend/direct-native-form');
        forms.assertDirectFormValues(target.form.fields, values);
      } catch (error) { return { ok: false, error: (error as Error).message }; }
    }
    if (target.native_form_owner || run.input_snapshot.personal_bot_owner_id || run.input_snapshot.direct_delivery) {
      if (!await isOriginalFormWaiting(userId, cid, target)) return { ok: false, error: 'form continuation is no longer waiting' };
      continuationPending = true;
    }
  }
  // Only a persisted directory picker belonging to the replying coding
  // agent can change the workspace. Validate before consuming the form.
  const directoryChoice = target.from === agentId && !target.native_form_owner
    && target.form.fields.some(field => field.id === 'project_dir' && field.type === 'directory' && field.required)
    ? await (await import('./gateway-workspace')).prepareGatewayDirectoryChoice(
        userId, cid, agentId, values.project_dir, assertHostCurrent,
      )
    : undefined;
  if (target.form.submitted) {
    if (!sameFormValues(target.form.values, values)) return { ok: false, error: 'confirmed form values conflict' };
    if (target.form.submit_request_id && target.form.submission_text) {
      const claim = await _readSubmitClaimStrict(userId, cid, target.form.submit_request_id);
      if (claim && claim.state !== 'preparing') return { ok: false, error: 'form continuation already accepted' };
      await directoryChoice?.(true);
      return { ok: true, submission: { text: target.form.submission_text, agent_id: agentId, submit_request_id: target.form.submit_request_id, continuation_pending: continuationPending } };
    }
  }
  const encoded = encodeSubmission(
    { form_id: formId, agent_id: agentId, fields: target.form.fields },
    values,
  );
  // `buildMention` keeps the display name verbatim (whitespace included);
  // falling back to the id keeps the dispatch working if the agent was
  // renamed/disabled between form emit and submit. User-owned plan forms
  // deliberately keep `@user`: it is stripped from persisted text while
  // routing the replay to the user actor, which lets plan reconciliation
  // consume the answer without starting a commander turn.
  let mention = buildMention(agentId);
  if (agentId !== USER_ID) {
    try {
      const agentsFeat = await import('../agents');
      const ag = await agentsFeat.getAgentForChatDispatch(userId, agentId);
      if (ag && ag.name) mention = buildMention(ag.name);
    } catch (err) {
      log.warn(`form-submit name lookup failed agent=${agentId}: ${(err as Error).message}`);
    }
  }
  // Newline (not space) between the @-mention and the bullet list so the
  // markdown renderer treats them as a paragraph followed by a list. With a
  // space, the leading `- ` of the first bullet sits inline with the mention
  // and gets parsed as a hyphen in prose, dropping the first field out of
  // the list and leaving subsequent bullets visually orphaned.
  const submissionText = `${mention}\n${encoded}`;
  const requestId = `form_${cogSeedRequestFingerprint('submit', { uid: userId, cid, msgId, formId }).slice(0, 32)}`;

  const updated: ChatFormPayload = {
    ...target.form,
    submitted: true,
    values,
    submitted_at: target.form.submitted_at || nowIso(),
    submit_request_id: requestId,
    submission_text: submissionText,
  };

  const directConfirm=target.native_form_owner ? await (await import('../cogseed_backend/direct-native-form')).resolveDirectNativeForm(userId,cid,target) : null;
  const assertConfirmationCurrent = () => {
    assertHostCurrent();
    directConfirm?.isCurrent();
    return true;
  };
  const r = await rewriteJsonlLine<GroupMessage>(file, idx, (rec) => {
    assertConfirmationCurrent();
    if (!rec || rec.id !== msgId || (input.isCurrent || target.native_form_owner) && !sameFormValues(rec,target)) return null;
    return { ...rec, form: updated };
  }, input.isCurrent || directConfirm ? assertConfirmationCurrent : undefined);
  if (r.ok === false) {
    log.warn(`form mark failed user=${userId} cid=${cid} msgId=${msgId}: ${r.error}`);
    return { ok: false, error: r.error };
  }
  await directoryChoice?.(false);
  log.info(`form-submitted user=${userId} cid=${cid} msgId=${msgId} agent=${agentId} fields=${target.form.fields.length}`);

  // Expert-signals hook (plan §5 mount #4): one form_left_blank signal per
  // field the user didn't touch (kept blank OR kept default). Fire-and-
  // forget; failures never block the form submission.
  (async () => {
    try {
      const { emitSignal } = await import('../expert_signals');
      const { buildFormLeftBlankSignals } = await import('../expert_signals/extractors/event');
      const signals = buildFormLeftBlankSignals({
        cid, aid: agentId, turn_id: msgId, msg_id: msgId,
        fields: target.form.fields as any,
        values: (values || {}) as Record<string, unknown>,
      });
      for (const sig of signals) emitSignal(userId, sig);
    } catch (err) {
      log.warn(`expert-signals form_left_blank emit failed cid=${cid} msgId=${msgId}: ${(err as Error).message}`);
    }
  })();


  const sliceFile = conversationLayout(userId, cid).visibilityFile(agentId);
  if (fs.existsSync(sliceFile)) {
    const slice = await readJsonl<GroupMessage>(sliceFile, 100_000);
    const sIdx = slice.findIndex((m) => m.id === msgId);
    if (sIdx >= 0) {
      await rewriteJsonlLine<GroupMessage>(sliceFile, sIdx, (rec) => {
        if (!rec || rec.id !== msgId) return null;
        return { ...rec, form: updated };
      }, input.isCurrent ? assertHostCurrent : undefined);
    }
  }

  return { ok: true, submission: { text: submissionText, agent_id: agentId, submit_request_id: requestId, continuation_pending: continuationPending } };
}


/** Delete visible messages as versioned tombstones in the main log and all
 * actor slices. Persistent model sessions are purged so the next turn is
 * rebuilt from the filtered slices rather than retaining deleted context. */
export async function deleteMessages(
  userId: string,
  cid: string,
  messageIds: string[],
): Promise<{ ok: boolean; deleted: string[]; error?: string }> {
  if (!safeId(cid)) return { ok: false, deleted: [], error: 'invalid cid' };
  const ids = Array.from(new Set((Array.isArray(messageIds) ? messageIds : [])
    .filter((id) => typeof id === 'string' && safeId(id)))).slice(0, 100);
  if (!ids.length) return { ok: false, deleted: [], error: 'no messages selected' };
  const runtime = await runtimeStatus(userId, cid);
  if (runtime.processing) return { ok: false, deleted: [], error: 'conversation is running' };

  let mainFile: string;
  try {
    mainFile = await _ensureWritableConversationMessageFile(userId, cid);
  } catch (err) {
    log.warn('message delete legacy history promotion failed', { cid, error: logErrorRef(err) });
    return { ok: false, deleted: [], error: 'message history promotion failed' };
  }
  const mainRows = await readJsonl<GroupMessage>(mainFile, 100_000);
  const existing = new Set(mainRows
    .filter((msg) => ids.includes(msg.id) && !msg.deleted_at && !msg.dispatch)
    .map((msg) => msg.id));
  if (!existing.size) return { ok: false, deleted: [], error: 'messages not found' };

  const tombstoned = await _tombstoneMessagesEverywhere(userId, cid, existing, nowIso(), mainFile);
  if (tombstoned.ok === false) {
    log.error('message delete history rewrite failed', { cid, error: tombstoned.error });
    return { ok: false, deleted: [], error: 'message rewrite failed' };
  }

  try {
    await _resetConversationModelSessions(userId, cid);
  } catch (err) {
    log.warn('message delete session reset failed', { cid, error: logErrorRef(err) });
  }

  log.info(`messages-deleted user=${userId} cid=${cid} count=${existing.size}`);
  return { ok: true, deleted: Array.from(existing) };
}
