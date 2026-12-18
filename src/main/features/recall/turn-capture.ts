/** Ordinary completed-turn admission into the existing capture store.
 * The original producer's terminal source_scope is mandatory; current cid
 * scope can invalidate a snapshot, never reconstruct a missing historical one.
 * This staged entry queues only: extraction/dispatch remains a separate gate.
 */
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { safeId } from '../../storage';
import { getConversationSourceSnapshot, getMessages, withConversationSourceConsistency } from '../chats';
import { withCognitionTransition } from '../cognition_bridge';
import { readRun, runFileOf, hasRunExecutionUncertainty } from '../group_chat/run_store';
import { createReadInputProof } from '../../util/read-input-proof';
import { conversationLayout } from '../../util/project-layout';
import type { GroupMessage } from '../group_chat/visibility';
import { readRecallCaptureSettings, withRecallAutoApprovalLock } from './capture-settings';
import { isRecallConversationMessage } from './conversation-message-policy';
import { readDispatchSourceMessage } from './execution-result-content';
import { screenRecallCaptureValue } from './capture-value-screening';
import { cognitionMessageSourceRef } from './source-locator';
import { isCognitionSourceEnabled, cognitionSourceControlSnapshot } from './source-control';
import { prepareTaskLearningWriteGuard } from './task-learning-boundary';
import { normalizeLearningSourceOrigin, type ConversationTurnLearningSourceOriginV1 } from './learning-source-origin';
import { readRecallJsonRecord, updateRecallJsonRecord } from './store';
import type { RecallCaptureRecord } from './capture-service';

export interface AdmitConversationTurnCaptureInput {
  userId: string; conversationId: string; runId: string; terminalMessageId: string;
}
export type ConversationTurnCaptureAdmission =
  | { status: 'queued'; captureId: string }
  | { status: 'held' | 'skipped'; reason: string };
class TurnSourceHeld extends Error {}
function held(reason: string): never { throw new TurnSourceHeld(reason); }
const id = (value: unknown): value is string => typeof value === 'string' && safeId(value);

/** Read-only original-owner proof, also used by final provenance validation.
 * No caller-provided actor/scope or extra success callback is accepted. */
export async function readConversationTurnLearningSource(input: AdmitConversationTurnCaptureInput) {
  if (![input.userId, input.conversationId, input.runId, input.terminalMessageId].every(id)) held('source_identity_invalid');
  const assertAccount = (await import('../../model/core-agent/session-store')).captureSessionAccountGuard(input.userId);
  const conversationSource = await getConversationSourceSnapshot(input.userId, input.conversationId);
  const conversation = conversationSource?.conversation;
  const run = await readRun(input.userId, input.conversationId, input.runId);
  const messages = await getMessages(input.userId, input.conversationId, 2000);
  const matches = messages.filter(message => message.id === input.terminalMessageId);
  if (!conversation || conversation.deleted_at || !run || run.cid !== input.conversationId
    || run.run_id !== input.runId || run.status !== 'completed' || matches.length !== 1) held('source_unavailable');
  const terminal = matches[0];
  if (!isRecallConversationMessage(terminal) || terminal.from === 'user' || terminal.run_id !== run.run_id
    || !terminal.turn_end || !terminal.turn_id || terminal.terminal_status && terminal.terminal_status !== 'completed') held('source_terminal_mismatch');
  const actor = run.actors.find(candidate => candidate.agent_id === terminal.from);
  if (!actor || actor.terminal !== 'done' || !actor.dispatched.includes(terminal.turn_id)
    || run.input_snapshot.personal_bot_root && (run.input_snapshot.personal_bot_owner_id !== terminal.from
      || conversation.personal_bot_agent_id !== terminal.from)
    || conversation.personal_bot_agent_id && conversation.personal_bot_agent_id !== terminal.from) held('source_actor_mismatch');
  const snapshot = (terminal as GroupMessage & { source_scope?: unknown }).source_scope;
  if (snapshot === undefined) held('source_snapshot_missing');
  if (!snapshot || typeof snapshot !== 'object' || Array.isArray(snapshot)) held('source_snapshot_invalid');
  const raw = snapshot as Record<string, unknown>;
  if (Object.keys(raw).some(key => !['version', 'assistant_id', 'workspace_id', 'project_id'].includes(key))
    || raw.version !== 1 || raw.assistant_id !== terminal.from
    || raw.workspace_id !== null && !id(raw.workspace_id)
    || Object.hasOwn(raw, 'project_id') && !id(raw.project_id)) held('source_snapshot_invalid');
  if ((conversation.space_id || null) !== raw.workspace_id
    || (conversation.project_id || undefined) !== raw.project_id) held('source_scope_changed');
  const sourceOrigin = normalizeLearningSourceOrigin({ version: 1, kind: 'conversation_turn',
    conversationId: input.conversationId, runId: input.runId, turnId: terminal.turn_id,
    terminalMessageId: terminal.id, assistantId: terminal.from, workspaceId: raw.workspace_id,
    ...(raw.project_id !== undefined ? { projectId: raw.project_id } : {}) }) as ConversationTurnLearningSourceOriginV1;
  const membership = createReadInputProof();
  if (conversation.personal_bot_agent_id) {
    // Only the original assistant and space can admit this source. Read
    // membership preserves disabled definitions while observing revocation.
    try {
      const { resolvePersonalBotAgent, validatePersonalBotSpace } = await import('../personal_bot');
      await resolvePersonalBotAgent(input.userId, sourceOrigin.assistantId, { proof: membership });
      await validatePersonalBotSpace(input.userId, sourceOrigin.workspaceId, sourceOrigin.assistantId, membership, 'read');
    } catch { held('source_unavailable'); }
  }
  const assertConversationCurrent = () => {
    conversationSource!.assertCurrent();
    membership.assertCurrent();
  };
  const root = await readDispatchSourceMessage(input.userId, input.conversationId, input.runId);
  if (!root || run.input_snapshot.submitted_text !== root.text) held('source_submit_unverifiable');
  const first = messages.findIndex(message => message.id === root.id);
  const last = messages.findIndex(message => message.id === terminal.id);
  if (first < 0 || last < first) held('source_range_unavailable');
  const selected = messages.slice(first, last + 1).filter(isRecallConversationMessage);
  if (selected.some(message => message.run_id !== run.run_id || message.from !== 'user' && message.from !== terminal.from)
    || !selected.some(message => message.id === root.id)) held('source_range_mismatch');
  const sourceRefs = [{ kind: 'conversation' as const, subtype: 'session' as const, taxonomyVersion: 2 as const, id: input.conversationId },
    ...selected.map(message => cognitionMessageSourceRef(input.conversationId, message))];
  for (const ref of sourceRefs) if (!await isCognitionSourceEnabled(input.userId, ref)) held('source_unavailable');
  const learning = await prepareTaskLearningWriteGuard(input.userId, { sourceRefs });
  assertAccount(); assertConversationCurrent();
  return { sourceOrigin, messages: selected, sourceRefs, assertAccount, learning, run, root, terminal, conversation,
    assertConversationCurrent };
}

/** Ordinary classification belongs here, not in the shared task source reader.
 * Re-read the original durable Run, never today's conversation task pointers.
 * The returned fence participates in the last capture write/rename boundary. */
export async function assertOrdinaryConversationTurnLearningSource(input: AdmitConversationTurnCaptureInput) {
  return readOrdinaryTurnSource(input, true);
}

async function readOrdinaryTurnSource(input: AdmitConversationTurnCaptureInput, allowSummaryRefresh: boolean,
  originalAccount?: () => void): Promise<Awaited<ReturnType<typeof readConversationTurnLearningSource>> & { assertCurrent(): boolean }> {
  originalAccount?.();
  const source = await readConversationTurnLearningSource(input);
  const initialAccount = originalAccount || source.assertAccount;
  initialAccount();
  try {
    const proof = createReadInputProof();
    proof.file(runFileOf(input.userId, input.conversationId, input.runId));
    const layout = conversationLayout(input.userId, input.conversationId, source.conversation.project_id ?? null);
    proof.file(layout.metaFile); proof.file(layout.messageFile);
    // Register content bytes, then re-read through the owning source API: the
    // first read cannot be used as a grant for bytes changed before observation.
    const verified = await readConversationTurnLearningSource(input);
    if (!isDeepStrictEqual(verified.sourceOrigin, source.sourceOrigin)
      || !isDeepStrictEqual(verified.messages, source.messages)) held('source_origin_changed');
    const controls = source.sourceRefs.map(ref => cognitionSourceControlSnapshot(input.userId, ref));
    const conversationSnapshot = await getConversationSourceSnapshot(input.userId, input.conversationId,
      source.conversation.project_id ?? null);
    const conversation = conversationSnapshot?.conversation;
    if (!conversation || !isDeepStrictEqual(conversation, source.conversation)) held('source_scope_changed');
    const run = await readRun(input.userId, input.conversationId, input.runId);
    const fact = run?.kstar_provenance_resolution;
    if (!run || run.status !== 'completed' || !run.input_snapshot.personal_bot_root
      || run.interruption_reason || hasRunExecutionUncertainty(run)
      || !isDeepStrictEqual(run, source.run) || !fact || fact.resolution !== 'none'
      || fact.raw_state_read !== 'succeeded' || fact.control_binding_attempted !== false
      || fact.run_id !== input.runId || fact.conversation_id !== input.conversationId
      || fact.source_message_id !== source.root.id || fact.actor_id !== source.sourceOrigin.assistantId
      || fact.turn_id !== source.sourceOrigin.turnId
      || fact.owner_final_delivery_step_id !== input.terminalMessageId
      || run.owner_final_delivery_step_id !== input.terminalMessageId
      || run.actors.some(actor => actor.terminal !== 'done')
      || run.execution_ledger?.continuations.some(claim => claim.state === 'owed')
      || run.execution_ledger?.executions.some(execution => execution.nativeForm
        ? !execution.nativeForm.receipt : !execution.settlement)
      || !source.terminal.to?.includes('user') || source.terminal.form
      || source.terminal.failure_kind || source.terminal.failure_code || source.terminal.deleted_at)
      held('ordinary_source_unverifiable');
    for (const ref of source.sourceRefs) if (!await isCognitionSourceEnabled(input.userId, ref)) held('source_unavailable');
    await source.learning.assertCurrent();
    const assertCurrent = () => {
      initialAccount(); source.assertAccount(); source.assertConversationCurrent();
      verified.assertConversationCurrent(); conversationSnapshot!.assertCurrent(); proof.assertCurrent();
      if (source.sourceRefs.some((ref, index) => cognitionSourceControlSnapshot(input.userId, ref) !== controls[index]))
        held('source_unavailable');
      return true;
    };
    assertCurrent();
    return { ...source, assertCurrent };
  } catch (error) {
    initialAccount(); source.assertAccount();
    if (allowSummaryRefresh && source.run.summary_publication?.status === 'pending') {
      const latest = await readRun(input.userId, input.conversationId, input.runId,
        source.conversation.project_id ?? null);
      initialAccount(); source.assertAccount();
      const sourceFacts = ({ updated_at: _clock, summary_publication: _publication, ...facts }: typeof source.run) => facts;
      const previousPublication = source.run.summary_publication;
      // The original publisher may settle after the formal terminal. Reobserve
      // once from the original owners only for that exact housekeeping change.
      // No source/actor/authorization fact is relaxed and no old fence survives.
      if (latest?.summary_publication?.status === 'published'
        && latest.summary_publication.message_id === previousPublication.message_id
        && latest.summary_publication.publication_id === previousPublication.publication_id
        && isDeepStrictEqual(sourceFacts(latest), sourceFacts(source.run))) {
        return readOrdinaryTurnSource(input, false, initialAccount);
      }
    }
    throw error;
  }
}

/** Final-source verifier: missing source_scope stays held; no reconstruction. */
export async function assertConversationTurnLearningSourceCurrent(userId: string, expected: ConversationTurnLearningSourceOriginV1,
  expectedMessageIds?: readonly string[]): Promise<void> {
  const current = await readConversationTurnLearningSource({ userId, conversationId: expected.conversationId,
    runId: expected.runId, terminalMessageId: expected.terminalMessageId });
  if (!isDeepStrictEqual(current.sourceOrigin, expected)
    || expectedMessageIds && !isDeepStrictEqual(current.messages.map(message => message.id), expectedMessageIds)) held('source_origin_changed');
  await current.learning.assertCurrent(); current.assertAccount(); current.assertConversationCurrent();
}

export async function admitConversationTurnCapture(input: AdmitConversationTurnCaptureInput): Promise<ConversationTurnCaptureAdmission> {
  try {
    const assertAccount = (await import('../../model/core-agent/session-store')).captureSessionAccountGuard(input.userId);
    const settings = await readRecallCaptureSettings(input.userId);
    if (!settings.enabled) return { status: 'skipped', reason: 'disabled' };
    const source = await assertOrdinaryConversationTurnLearningSource(input);
    const screening = screenRecallCaptureValue(source.messages.map(message => ({ role: message.from === 'user' ? 'user' as const : 'assistant' as const, text: message.text })));
    if (!screening.eligible) return { status: 'skipped', reason: 'trivial_exchange' };
    if (source.messages.some(message => message.cognition_save_receipts?.length)) return { status: 'skipped', reason: 'already_saved' };
    const captureId = `capture-turn-${createHash('sha256').update(JSON.stringify([input.conversationId, input.runId,
      input.terminalMessageId, source.messages.map(message => message.id)])).digest('hex').slice(0, 32)}`;
    // Existing owner order: cognition -> capture grant -> source transcript.
    return await withCognitionTransition(input.userId, () => withRecallAutoApprovalLock(input.userId, () =>
      withConversationSourceConsistency(input.userId, [input.conversationId], async (): Promise<ConversationTurnCaptureAdmission> => {
        assertAccount(); source.assertAccount(); await source.learning.assertCurrent();
        await assertConversationTurnLearningSourceCurrent(input.userId, source.sourceOrigin, source.messages.map(message => message.id));
        source.assertCurrent();
        if (!(await readRecallCaptureSettings(input.userId)).enabled) return { status: 'skipped', reason: 'disabled' };
        const existing = await readRecallJsonRecord(input.userId, 'captures', captureId);
        if (existing) {
          if (!isDeepStrictEqual(existing.sourceOrigin, source.sourceOrigin)) held('source_origin_changed');
          return { status: 'queued', captureId };
        }
        const now = new Date().toISOString(), day = now.slice(0, 10);
        const { countRecallTurnCapturesForDay } = await import('./capture-service');
        if (await countRecallTurnCapturesForDay(input.userId, day) >= 20)
          return { status: 'skipped', reason: 'budget_deferred' };
        const record: RecallCaptureRecord = { schemaVersion: 1, taxonomyVersion: 2, ownerId: input.userId,
          id: captureId, conversationId: input.conversationId, terminalRunId: input.runId,
          anchorMessageId: source.messages[0].id, messageIds: source.messages.map(message => message.id),
          sourceOrigin: source.sourceOrigin, status: 'queued', visibility: 'internal', screeningStatus: 'pending',
          screeningSignals: screening.signals, executionPolicy: 'turn', reviewDay: day, attempt: 1,
          candidateIds: [], createdAt: now, updatedAt: now };
        await updateRecallJsonRecord(input.userId, 'captures', captureId, async current => {
          assertAccount(); await source.learning.assertCurrent();
          await assertConversationTurnLearningSourceCurrent(input.userId, source.sourceOrigin, record.messageIds);
          source.assertCurrent();
          return current || record;
        }, { isCurrent: () => { assertAccount(); return source.assertCurrent(); } });
        return { status: 'queued', captureId };
      })));
  } catch (error) {
    // Admission failure never changes the original business task/Run.
    const reason = error instanceof TurnSourceHeld ? error.message
      : /^(?:task_scope_deny|task_scope_source_unverifiable)$/.test((error as Error).message || '') ? (error as Error).message
        : 'source_unavailable';
    return { status: 'held', reason };
  }
}
