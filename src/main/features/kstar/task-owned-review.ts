/** One terminal task -> budgeted, tool-free API review -> manual-confirmation
 * candidate. No timer, historical discovery, generic Recall grant or activation.
 * Handles are host capabilities tied to exact persisted evidence and the active
 * account generation. Source controls/denies are rechecked before and after calls.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { fileEditLock } from '../../util/locks';
import { readJsonl } from '../../storage';
import { conversationMessageReadFile } from '../../util/project-layout';
import type { GroupMessage } from '../group_chat/visibility';
import { readKstarEpisode, readKstarJsonRecord, replaceKstarJsonRecord } from './episode-store';
import { readKstarRequirement, readKstarTask, readConversationTaskState, appendTaskOwnedKstarEpisodeMembership } from './requirement-store';
import { readContextProjection } from '../recall/context-projection';
import { cognitionMessageSourceRef, readLocatedMessage, readLocatedSource } from '../recall/source-locator';
import { isCognitionSourceEnabled, cognitionSourceControlSnapshot } from '../recall/source-control';
import { prepareTaskLearningWriteGuard } from '../recall/task-learning-boundary';
import { normalizeCognitionSourceRefs, type CognitionSourceRef } from '../recall/source-service';
import { isOperationalReviewReason, reusableReviewLesson } from './review-lesson';
import type { KstarEpisodeRecord, KstarReviewRecord } from './types';
import type { KstarReviewInferenceOptions } from './review-inference';
import type { WorldModelActorScope } from '../recall/world-model-reconciliation';
import { kstarRecordPath } from './paths';
import type { TaskLearningSourceOriginV1 } from '../recall/learning-source-origin';
import { captureSessionAccountGuard } from '../../model/core-agent/session-store';
import { createReadInputProof } from '../../util/read-input-proof';
import { conversationLayout } from '../../util/project-layout';
import { recallJsonRecordPath } from '../recall/paths';

const hash = (v: unknown) => createHash('sha256').update(JSON.stringify(v)).digest('hex');
const exhausted = (code?: string) => /(?:tool_call_limit|budget_exhausted|model_call_limit|token_limit|retry_exhausted)/.test(code || '');
const writeScope = new AsyncLocalStorage<() => Promise<void>>();
export async function assertTaskOwnedWriteCurrent(): Promise<void> { await writeScope.getStore()?.(); }
const capabilities = new WeakMap<object, { userId: string; episode: string; sourceRevision: string }>();
const fenceChanged = (error: unknown) => Object.assign(new Error((error as Error).message), { code: 'TASK_REVIEW_FENCE_CHANGED' });

/** Resolve only IDs already bound to this task. Raw historical message IDs are
 * resolved within their durable parent, never by excerpt/name/global search. */
export async function readTaskOwnedSource(userId: string, expected: KstarEpisodeRecord,
  options: { requireSourceOrigin?: true } = {}) {
  const nativeOriginRead = options.requireSourceOrigin === true && expected.sessionKind === 'cogseed_runtime';
  const nativeAccount = nativeOriginRead ? captureSessionAccountGuard(userId) : undefined;
  const nativeProof = nativeOriginRead ? createReadInputProof() : undefined;
  nativeAccount?.();
  if (nativeProof) {
    nativeProof.file(kstarRecordPath(userId, 'episodes', expected.id));
    if (expected.taskId) nativeProof.file(kstarRecordPath(userId, 'tasks', expected.taskId));
    if (expected.requirementId) nativeProof.file(kstarRecordPath(userId, 'requirements', expected.requirementId));
    if (expected.projectionId) nativeProof.file(recallJsonRecordPath(userId, 'projections', expected.projectionId));
  }
  let assertNativeCurrent: (() => void) | undefined;
  let nativeEvidence: unknown;
  const episode = await readKstarEpisode(userId, expected.id);
  if (!episode || !isDeepStrictEqual(episode, expected) || episode.ownerId !== userId || episode.r.status !== 'completed'
    || exhausted(episode.r.failureCode) || !episode.taskId || !episode.requirementId || !episode.projectionId)
    throw new Error('task_review_terminal_source_unavailable');
  const requirement = await readKstarRequirement(userId, episode.requirementId);
  const task = await readKstarTask(userId, episode.taskId);
  if (!requirement || !task || requirement.taskId !== task.id || !task.requirementIds.includes(requirement.id)
    || task.conversationId !== requirement.conversationId || task.status === 'abandoned' || task.closeReason === 'aborted'
    || requirement.status === 'abandoned' || !requirement.projectionIds.includes(episode.projectionId)
    || !requirement.userMessageIds.length || requirement.userMessageIds.length > 100)
    throw new Error('task_review_membership_unavailable');
  const projection = await readContextProjection(userId, episode.projectionId, { preserveSourceBindings: true });
  if (projection.status !== 'confirmed' || projection.taskRunId !== task.id || projection.conversationId !== requirement.conversationId
    || !['user_confirmed', 'workspace_policy', 'not_required', 'model_selected'].includes(projection.authorization)
    || projection.workspaceId !== requirement.workspaceId || episode.s.workspaceId !== requirement.workspaceId)
    throw new Error('task_review_projection_unavailable');
  let backend: Awaited<ReturnType<typeof import('../cogseed_backend/task-store').readCogSeedTask>>;
  if (nativeOriginRead || task.cogseedTaskId) {
    const tasks = await import('../cogseed_backend/task-store');
    // Native history belongs to this episode's exact original request, never
    // the KSTAR task's mutable latest backend reverse pointer.
    if (nativeOriginRead && !episode.requestId) throw new Error('task_review_native_identity_unavailable');
    backend = nativeOriginRead ? await tasks.readCogSeedTaskByRequestIdStrict(userId, episode.requestId!)
      : await tasks.readCogSeedTask(userId, task.cogseedTaskId!);
    if (!backend || backend.ownerId !== userId || backend.kstarTaskId !== task.id || backend.kstarRequirementId !== requirement.id
      || backend.status === 'cancelled' || exhausted(backend.errorCode)) throw new Error('task_review_foreground_stopped');
  }
  const cid = requirement.conversationId;
  if (nativeProof) {
    const files = conversationLayout(userId, cid);
    nativeProof.file(files.metaFile); nativeProof.file(files.indexFile);
    nativeProof.file(conversationMessageReadFile(userId, cid));
  }
  const run = episode.sessionKind === 'group_chat' && episode.taskRunId
    ? await (await import('../group_chat/run_store')).readRun(userId, cid, episode.taskRunId) : null;
  if (episode.sessionKind === 'group_chat' && (!run || run.run_id !== episode.taskRunId || run.cid !== cid
    || run.status !== 'completed' || run.actors.some(a => exhausted(a.reason)))) throw new Error('task_review_run_unavailable');
  const refs: CognitionSourceRef[] = [];
  const messages = new Map<string, NonNullable<Awaited<ReturnType<typeof readLocatedMessage>>>['message']>();
  const addMessage = async (id: string, root = false) => {
    const owned = await readLocatedMessage(userId, { conversationId: cid, messageId: id });
    if (!owned || root && owned.message.from !== 'user'
      || run && !root && owned.message.run_id !== run.run_id) throw new Error('task_review_message_unavailable');
    messages.set(id, owned.message);
    refs.push(cognitionMessageSourceRef(cid, { id, text: owned.message.text || '' }));
  };
  for (const id of requirement.userMessageIds) await addMessage(id, true);
  if (run && ![...messages.values()].some(m => m.from === 'user' && m.text === run.input_snapshot.submitted_text))
    throw new Error('task_review_run_source_mismatch');
  // Episode message IDs are host-frozen terminal membership. No conversation
  // tail is used to fill gaps or enrich the model with another task's history.
  for (const ref of episode.evidenceRefs) {
    if (ref.kind === 'conversation' && ref.subtype === 'message') {
      if (ref.locator && ref.locator.conversationId !== cid) throw new Error('task_review_foreign_message');
      const messageId = ref.locator?.messageId || ref.id;
      await addMessage(messageId, requirement.userMessageIds.includes(messageId));
    }
  }
  for (const ref of projection.sourceRefs) {
    if (ref.locator) {
      const read = await readLocatedSource(userId, ref);
      if (read.state !== 'available') throw new Error('task_review_projection_source_changed');
    }
  }
  // New task-owned draft capture requires the actual group Run/terminal
  // source. Legacy review reads retain their original shape; native origins
  // without an equivalent owning proof stay held, never inferred from names
  // or today's conversation. taskId below is the OWNING KSTAR domain.
  let sourceOrigin: TaskLearningSourceOriginV1 | undefined;
  if (nativeOriginRead) {
    if (!backend || backend.status !== 'completed' || backend.executionKind !== 'cogseed-native'
      || !backend.agentId || backend.lastResumeRequestId !== undefined || !backend.executionId
      || backend.conversationId !== cid || backend.requestId !== episode.requestId
      || backend.runtimeSessionId !== episode.runtimeSessionId || backend.runtimeRunId !== episode.taskRunId
      || backend.kstarProjectionId !== projection.id || !requirement.episodeIds.includes(episode.id)
      || !episode.taskRunId || !episode.runtimeSessionId || !episode.requestId)
      throw new Error('task_review_native_completion_unavailable');
    const [tasks, taskPaths, sessions, instances, execution, runtime, originOwner, contentOwner] = await Promise.all([
      import('../cogseed_backend/task-store'), import('../cogseed_backend/paths'), import('../cogseed_backend/session-store'),
      import('./execution-instance-store'), import('./execution-instance-service'), import('../cogseed_runtime/store'),
      import('./host-execution-origin'), import('../recall/runtime-result-content'),
    ]);
    nativeAccount!();
    nativeProof!.file(taskPaths.cogseedTaskFile(userId, backend.taskId));
    nativeProof!.file(taskPaths.cogseedRequestClaimFile(userId, backend.requestId));
    nativeProof!.file(taskPaths.cogseedSessionFile(userId, backend.sessionId));
    if (backend.kstarForecastId) nativeProof!.file(recallJsonRecordPath(userId, 'world-model-forecasts', backend.kstarForecastId));
    const session = await sessions.readCogSeedSession(userId, backend.sessionId);
    if (!session || session.ownerId !== userId || session.runtimeSessionId !== backend.runtimeSessionId
      || session.conversationId !== cid || session.agentId !== backend.agentId
      || !isDeepStrictEqual(backend, await tasks.readCogSeedTaskByRequestIdStrict(userId, episode.requestId)))
      throw new Error('task_review_native_identity_unavailable');
    const runId = execution.executionRunIdForRequest(episode.requestId);
    nativeProof!.file(kstarRecordPath(userId, instances.ACTIVE_INSTANCE_COLLECTION, instances.activeInstanceRecordId(runId)));
    const active = await instances.readActiveExecutionInstance(userId, runId);
    if (!active || active.instance.taskId !== backend.taskId || active.instance.continuation || !active.instance.kstarOrigin)
      throw new Error('task_review_native_frozen_origin_unavailable');
    nativeProof!.file(kstarRecordPath(userId, instances.INSTANCE_COLLECTION, active.instance.instanceId));
    if (!isDeepStrictEqual(active.instance, await instances.readExecutionInstance(userId, active.instance.instanceId, { required: true })))
      throw new Error('task_review_native_frozen_origin_unavailable');
    nativeProof!.file(runtime.runtimeRunMetaFile(userId, episode.taskRunId));
    nativeProof!.file(runtime.runtimeRunEventsFile(userId, episode.taskRunId));
    const origin = active.instance.kstarOrigin;
    if (origin.requestId !== episode.requestId || origin.runtimeSessionId !== episode.runtimeSessionId
      || origin.kstarTaskId !== task.id || origin.requirementId !== requirement.id || origin.projectionId !== projection.id)
      throw new Error('task_review_native_frozen_origin_unavailable');
    const facts = await originOwner.readValidatedHostExecutionOriginFacts(userId, backend, origin);
    nativeAccount!();
    if (!facts || facts.assistantId !== backend.agentId || facts.conversationId !== cid
      || facts.resolvedWorkspaceId !== (requirement.workspaceId ?? null)
      || facts.resolvedWorkspaceId !== (task.workspaceId ?? null)
      || facts.resolvedWorkspaceId !== (projection.workspaceId ?? null) || facts.projectId !== projection.projectId)
      throw new Error('task_review_native_origin_scope_mismatch');
    const meta = await runtime.readRuntimeRunMeta(userId, episode.taskRunId);
    const events = await runtime.readRuntimeRunEvents(userId, episode.taskRunId);
    if (meta?.status !== 'completed' || meta.run_id !== episode.taskRunId || meta.request_id !== episode.requestId
      || meta.runtime_session_id !== episode.runtimeSessionId || events.some(event => event.request_id !== episode.requestId
        || event.runtime_session_id !== episode.runtimeSessionId || event.metadata?.runtime_run_id !== episode.taskRunId))
      throw new Error('task_review_native_terminal_unavailable');
    // Content owner enforces exact request/session and one completed nonempty
    // terminal. Its current-conversation scope is deliberately NOT authority.
    const result = await contentOwner.readRuntimeResultContent(userId, backend.taskId);
    if (result.source.runId !== episode.taskRunId || result.source.requestId !== episode.requestId
      || result.source.runtimeSessionId !== episode.runtimeSessionId || result.content.text !== episode.r.finalText)
      throw new Error('task_review_native_terminal_unavailable');
    sourceOrigin = { version: 1, kind: 'task', conversationId: cid, assistantId: backend.agentId,
      workspaceId: facts.resolvedWorkspaceId, ...(facts.projectId ? { projectId: facts.projectId } : {}),
      taskId: task.id, requirementId: requirement.id, episodeIds: [episode.id] };
    nativeEvidence = { host: backend, instance: active.instance, origin, meta,
      terminal: { source: result.source, refs: result.content.refs } };
    assertNativeCurrent = () => { nativeAccount!(); nativeProof!.assertCurrent(); };
    assertNativeCurrent();
  } else if (options.requireSourceOrigin) {
    if (!run) throw new Error('task_review_source_origin_unavailable');
    // A dispatched turn can be an intermediate owner reply. Follow only the
    // original host's final-delivery pointer, using the same read-only facts as
    // collaboration recovery, without calling its workflow reconciliation.
    const { captureSessionAccountGuard } = await import('../../model/core-agent/session-store');
    const account = captureSessionAccountGuard(userId);
    const proof = (await import('../../util/read-input-proof')).createReadInputProof();
    const runs = await import('../group_chat/run_store');
    proof.file(runs.runFileOf(userId, cid, run.run_id));
    if (!isDeepStrictEqual(run, await runs.readRun(userId, cid, run.run_id)))
      throw new Error('task_review_formal_source_changed');
    const ownerId = run.input_snapshot.personal_bot_owner_id;
    const formalId = run.owner_final_delivery_step_id;
    if (!run.input_snapshot.personal_bot_root || !ownerId || !formalId || run.interruption_reason
      || runs.hasRunExecutionUncertainty(run) || !run.actors.length || run.actors.some(actor => actor.terminal !== 'done')
      || run.execution_ledger?.continuations.some(claim => claim.state === 'owed')
      || run.execution_ledger?.executions.some(execution => execution.nativeForm
        ? !execution.nativeForm.receipt : !execution.settlement))
      throw new Error('task_review_formal_delivery_unsettled');
    const access = await (await import('../personal_bot_collaboration'))
      .capturePersonalBotCollaborationAccess(userId, cid, run, [ownerId]);
    const tasks = await import('../cogseed_backend/task-store');
    const taskPaths = await import('../cogseed_backend/paths');
    proof.directory(taskPaths.cogseedTasksDirectory(userId));
    const scopedTasks = (await tasks.listCogSeedTasks(userId)).filter(row => row.ownerId === userId
      && row.conversationId === cid && row.groupChatRunId === run.run_id && !row.archivedAt);
    const roots = scopedTasks.filter(row => row.executionKind === 'group-chat' && !row.parentTaskId);
    if (roots.length !== 1 || roots[0].status !== 'completed'
      || scopedTasks.some(row => !['completed', 'failed', 'cancelled'].includes(row.status)))
      throw new Error('task_review_formal_root_unsettled');
    for (const row of scopedTasks) {
      proof.file(taskPaths.cogseedTaskFile(userId, row.taskId));
      if (!isDeepStrictEqual(row, await tasks.readCogSeedTask(userId, row.taskId)))
        throw new Error('task_review_formal_source_changed');
    }
    // Resolve the original row uniquely, but never use the transcript scan to
    // repair frozen episode membership (including the producer's 100-ref cap).
    const transcriptFile = conversationMessageReadFile(userId, cid);
    proof.file(transcriptFile);
    const rows = await readJsonl<GroupMessage>(transcriptFile, 0);
    const deliveries = rows.filter(row => row.id === formalId);
    const delivery = deliveries[0];
    const owner = run.actors.find(actor => actor.agent_id === ownerId);
    const frozen = episode.evidenceRefs.some(ref => ref.kind === 'conversation' && ref.subtype === 'message'
      && (ref.locator ? ref.locator.conversationId === cid && ref.locator.messageId === formalId : ref.id === formalId));
    if (!frozen || !messages.has(formalId) || deliveries.length !== 1
      || !isDeepStrictEqual(delivery, messages.get(formalId)) || delivery.run_id !== run.run_id || delivery.from !== ownerId
      || !Array.isArray(delivery.to) || !delivery.to.includes('user') || !delivery.turn_end || !delivery.turn_id
      || !owner?.dispatched.includes(delivery.turn_id) || delivery.deleted_at || delivery.form
      || delivery.failure_kind || delivery.failure_code
      || delivery.terminal_status && delivery.terminal_status !== 'completed')
      throw new Error('task_review_formal_delivery_source_unavailable');
    if (await (await import('../group_chat/form-continuation')).hasPendingFormContinuation(userId, cid, run.run_id))
      throw new Error('task_review_formal_delivery_form_pending');
    const protection = await (await import('../p3394_bridge/background-recovery'))
      .readOriginalBackgroundProtection(userId, cid, run.run_id);
    if (protection.taskIds.length || protection.actorIds.length || protection.claimIds.length)
      throw new Error('task_review_formal_delivery_unsettled');
    const { isRecallConversationMessage } = await import('../recall/conversation-message-policy');
    const turn = await (await import('../recall/turn-capture')).readConversationTurnLearningSource({
      userId, conversationId: cid, runId: run.run_id, terminalMessageId: formalId,
    });
    const origin = turn.sourceOrigin;
    if ((task.workspaceId || null) !== origin.workspaceId || (requirement.workspaceId || null) !== origin.workspaceId
      || (projection.workspaceId || null) !== origin.workspaceId || projection.projectId !== origin.projectId
      || !requirement.userMessageIds.includes(turn.messages[0].id)
      || turn.messages.some(message => !messages.has(message.id))
      || [...messages.values()].filter(isRecallConversationMessage).some(message => message.run_id !== run.run_id
        || message.from !== 'user' && message.from !== origin.assistantId))
      throw new Error('task_review_source_origin_scope_mismatch');
    await turn.learning.assertCurrent(); turn.assertAccount();
    account(); access(); proof.assertCurrent(); protection.isCurrent();
    sourceOrigin = { version: 1, kind: 'task', conversationId: cid,
      assistantId: origin.assistantId, workspaceId: origin.workspaceId,
      ...(origin.projectId ? { projectId: origin.projectId } : {}),
      taskId: task.id, requirementId: requirement.id, episodeIds: [episode.id] };
  }
  refs.push({ kind: 'execution_evaluation', subtype: 'execution', taxonomyVersion: 2, id: episode.id });
  const sourceRefs = normalizeCognitionSourceRefs(refs);
  const controls = [];
  for (const ref of [...episode.evidenceRefs, ...projection.sourceRefs, ...sourceRefs]) {
    if (!await isCognitionSourceEnabled(userId, ref)) throw new Error('task_review_source_revoked');
    controls.push(cognitionSourceControlSnapshot(userId, ref));
  }
  let actorScope: WorldModelActorScope | undefined;
  if (run) {
    const current = await readConversationTaskState(userId, cid);
    const lastReceipt = current?.controlReceipts?.at(-1);
    const lastRoute = current?.routingDecisions?.at(-1);
    // Model finish clears the active pointers before terminal capture. Its
    // latest durable finish receipt still identifies this conversation's last
    // governed task; a different/newer task never lends this roster to it.
    const latestFinished = !current?.currentTaskId && !current?.currentRequirementId
      && lastReceipt?.operation === 'finish' && lastReceipt.status === 'ok'
      && lastReceipt.taskId === task.id && lastReceipt.requirementId === requirement.id
      && lastRoute?.kind === 'model_tool_finish' && !!lastRoute.sourceMessageId
      && requirement.userMessageIds.includes(lastRoute.sourceMessageId)
      && messages.get(lastRoute.sourceMessageId)?.run_id === run.run_id;
    const currentTask = current?.currentTaskId === task.id && current.currentRequirementId === requirement.id || latestFinished;
    let usedCurrentRoster = false;
    const actors = [];
    for (const id of run.input_snapshot.member_agent_ids) {
      const names = [...new Set([...messages.values()].filter(m => m.from === id && m.run_id === run.run_id)
        .map(m => 'from_name' in m && typeof m.from_name === 'string' ? m.from_name : '').filter(Boolean))];
      let name = names.length === 1 ? names[0] : undefined;
      // Only the host's current task may resolve an absent historical label
      // through its exact member IDs. Never search all agents or apply today's
      // roster to an arbitrary older task. The resolved roster is fenced below.
      if (!name && !names.length && currentTask) {
        const agent = await (await import('../agents')).getAgentRuntimeSpecForUser(userId, id);
        if (agent?.agent_id === id && agent.name) { name = agent.name; usedCurrentRoster = true; }
      }
      actors.push({ id, ...(name ? { name } : {}) });
    }
    actorScope = { taskId: task.id, source: usedCurrentRoster ? 'current_roster' : 'task_snapshot', actors,
      rootActorId: run.input_snapshot.personal_bot_root ? run.input_snapshot.personal_bot_owner_id : 'commander' };
  }
  if (nativeOriginRead) {
    const learning = await prepareTaskLearningWriteGuard(userId, { sourceRefs: [...episode.evidenceRefs, ...projection.sourceRefs, ...sourceRefs],
      execution: { taskId: backend!.taskId, conversationId: cid } });
    await learning.assertCurrent();
    if ([...episode.evidenceRefs, ...projection.sourceRefs, ...sourceRefs]
      .some((ref, index) => cognitionSourceControlSnapshot(userId, ref) !== controls[index]))
      throw new Error('task_review_source_revoked');
    assertNativeCurrent!();
  }
  return { episode, requirement, task, sourceRefs, actorScope, ...(sourceOrigin ? { sourceOrigin } : {}),
    messages: [...messages.values()].map(m => ({ from: m.from, text: String(m.text || ''), ts: m.ts })),
    guardInputs: { sourceRefs: [...episode.evidenceRefs, ...projection.sourceRefs, ...sourceRefs],
      ...(backend ? { execution: { taskId: backend.taskId, conversationId: cid } } : {}) },
    // Lifecycle settlement may append membership/close the requirement during
    // this continuation. Identity, source content and run state stay frozen.
    revision: hash({ episode, projection, controls, messages: [...messages.values()], run, backend, actorScope,
      ...(sourceOrigin ? { sourceOrigin } : {}), ...(nativeEvidence ? { nativeEvidence } : {}),
      requirement: { id: requirement.id, taskId: task.id, conversationId: cid, goalText: requirement.goalText,
        userMessageIds: requirement.userMessageIds, projectionIds: requirement.projectionIds, workspaceId: requirement.workspaceId },
      task: { id: task.id, requirementIds: task.requirementIds, conversationId: task.conversationId, workspaceId: task.workspaceId } }) };
}

export interface TaskOwnedReviewDispatch {
  runModel(input: { systemPrompt: string; message: string }): Promise<string>;
  assertCurrent(): Promise<void>;
  sourceRefs: CognitionSourceRef[];
  messages: Array<{ from: string; text: string; ts?: string }>;
  actorScope?: WorldModelActorScope;
}
export async function assertTaskOwnedReviewDispatch(userId: string, episode: KstarEpisodeRecord, dispatch: TaskOwnedReviewDispatch): Promise<void> {
  const binding = capabilities.get(dispatch);
  if (!binding || binding.userId !== userId || binding.episode !== hash(episode)) throw new Error('task_review_dispatch_not_owned');
  await dispatch.assertCurrent();
}
export async function prepareTaskOwnedReview(userId: string, episode: KstarEpisodeRecord): Promise<TaskOwnedReviewDispatch> {
  let assertAccount: () => void;
  try { assertAccount = (await import('../../model/core-agent/session-store')).captureSessionAccountGuard(userId); }
  catch (error) { throw fenceChanged(error); }
  let source: Awaited<ReturnType<typeof readTaskOwnedSource>>;
  let learning: Awaited<ReturnType<typeof prepareTaskLearningWriteGuard>>;
  try {
    source = await readTaskOwnedSource(userId, episode);
    learning = await prepareTaskLearningWriteGuard(userId, source.guardInputs);
    assertAccount();
  } catch (error) {
    try { assertAccount(); } catch (accountError) { throw fenceChanged(accountError); }
    throw error;
  }
  const assertCurrent = async () => {
    try {
      assertAccount(); await learning.assertCurrent();
      if ((await readTaskOwnedSource(userId, episode)).revision !== source.revision) throw new Error('task_review_source_changed');
      assertAccount();
    } catch (error) {
      throw fenceChanged(error);
    }
  };
  let candidates: Awaited<ReturnType<typeof import('../recall/capture-model-selection').resolveRecallCaptureModelCandidates>>;
  try { candidates = await (await import('../recall/capture-model-selection')).resolveRecallCaptureModelCandidates(userId, []); }
  catch (error) { await assertCurrent(); throw error; }
  await assertCurrent();
  if (!candidates.length) throw new Error('task_review_model_not_configured');
  const signal = new AbortController().signal;
  const dispatch: TaskOwnedReviewDispatch = {
    assertCurrent, sourceRefs: source.sourceRefs, messages: source.messages, actorScope: source.actorScope,
    runModel: async input => {
      await assertCurrent();
      const { result } = await (await import('../recall/capture-model-routing')).runRecallCaptureModel(userId, {
        sessionId: `one-shot-task-review-${episode.id}`, modelCandidates: candidates,
        systemPrompt: input.systemPrompt, message: input.message, signal, maxOutputTokens: 3000,
        budget: { jobId: `task-review-${episode.id}`, stage: 'evolution' },
        shouldContinue: async () => { try { await assertCurrent(); return true; } catch { return false; } },
      });
      await assertCurrent();
      if (result.meta.aborted || result.meta.error || !result.text?.trim()) throw new Error('task_review_model_unavailable');
      return result.text.trim();
    },
  };
  capabilities.set(dispatch, { userId, episode: hash(episode), sourceRevision: source.revision });
  return dispatch;
}

export interface TaskOwnedDraftResult { status: 'awaiting_confirmation' | 'held' | 'skipped' | 'failed'; candidateId?: string; reason?: string }
export async function continueTaskOwnedDraft(userId: string, episode: KstarEpisodeRecord, review: KstarReviewRecord,
  dispatch: TaskOwnedReviewDispatch): Promise<TaskOwnedDraftResult> {
  const decisionLock = `${kstarRecordPath(userId, 'task-review-drafts', `draft-${episode.id}`)}.continuation`;
  return fileEditLock(decisionLock).runExclusive(() =>
    writeScope.run(dispatch.assertCurrent, () => continueDraft(userId, episode, review, dispatch)));
}
async function continueDraft(userId: string, episode: KstarEpisodeRecord, review: KstarReviewRecord,
  dispatch: TaskOwnedReviewDispatch): Promise<TaskOwnedDraftResult> {
  await assertTaskOwnedReviewDispatch(userId, episode, dispatch);
  const persistedReview = await (await import('./review-service')).readKstarReview(userId, episode.id);
  if (!isDeepStrictEqual(persistedReview, review)) throw new Error('caller review differs from persisted review');
  if (!reusableReviewLesson(review)) return { status: 'skipped', reason: 'no_reusable_lesson' };
  const draftId = `draft-${episode.id}`;
  const decisionRevision = hash([capabilities.get(dispatch)!.sourceRevision, review]);
  const previousDraft = await readKstarJsonRecord(userId, 'task-review-drafts', draftId);
  if (previousDraft?.decisionRevision === decisionRevision && previousDraft.status === 'skipped'
    && previousDraft.reason === 'model_declined') {
    await dispatch.assertCurrent();
    return { status: 'skipped', reason: 'model_declined' };
  }
  await appendTaskOwnedKstarEpisodeMembership(userId, episode.id, episode);
  const { notifyRequirementSettled, replaceEvolutionCard } = await import('./evolution-card');
  const card = await notifyRequirementSettled(userId, episode.requirementId!, 'requirement_closed');
  if (!card) return { status: 'held', reason: 'task_review_card_unavailable' };
  let result: TaskOwnedDraftResult;
  if (['skill_gap', 'template_gap'].includes(review.attribution) || review.skillTarget?.mode === 'new') {
    const provenance = await import('../recall/kstar-formation-provenance');
    const source = await provenance.captureKstarFormationSource(userId, { cardId: card.id, episodeId: episode.id, reviewId: review.id,
      target: 'skill', expectedAttempt: card.attempts.length + 1, expectedFingerprint: card.fingerprint }, { taskOwnedDraft: true });
    if (!isDeepStrictEqual(source.review, review) || !isDeepStrictEqual(source.episode, episode))
      throw new Error('caller source differs from persisted skill source');
    await dispatch.assertCurrent();
    const captureKey = provenance.kstarFormationCaptureKey(source.provenance);
    const { findCaptureCandidateReceipt, isTerminalCandidate } = await import('../recall/candidate-service');
    const recovered = await findCaptureCandidateReceipt(userId, captureKey);
    if (recovered && isTerminalCandidate(recovered.status)) {
      if (recovered.captureReceiptBindings?.[captureKey]?.sourceRevision !== source.provenance.sourceRevision)
        throw new Error('KSTAR skill receipt source binding unavailable');
      await dispatch.assertCurrent();
      return { status: 'skipped', candidateId: recovered.id, reason: `candidate_${recovered.status}` };
    }
    const candidate = await (await import('../cognition/candidate-submission')).submitCognitionCandidate(userId, {
      rawStatement: true, proposalTarget: 'skill', judgment: review.lesson!, value: review.lesson!, summary: review.lesson!.slice(0, 120),
      suggestedType: 'skill_method', suggestedAction: 'create', suggestedScope: source.workspaceId ? `space:${source.workspaceId}` : 'report', risk: 'medium',
      ...(source.workspaceId ? { spaceId: source.workspaceId } : {}), ...(source.scopePolicy ? { scopePolicy: source.scopePolicy } : {}),
      sourceRefs: source.sourceRefs, evidenceRefs: source.sourceRefs, kstarProvenance: source.provenance,
      captureKey,
      learningSignal: { expectedResult: review.expectedResult, actualResult: review.actualResult, deltaR: review.deltaR, deltaA: review.deltaA,
        outcome: review.outcome, confidence: review.confidence, source: 'review' },
      learningProvenance: { projectionId: episode.projectionId!, episodeId: episode.id, ruleRefs: [], attribution: review.attribution },
    });
    // The candidate save has returned and released source owners. Reuse the
    // package service's own locks rather than re-entering them from a save.
    await dispatch.assertCurrent();
    const staged = await (await import('../cognition/skill-formation')).stageSkillCandidatePackage(userId, candidate.id);
    await dispatch.assertCurrent();
    result = staged.status === 'staged'
      ? { status: 'awaiting_confirmation', candidateId: candidate.id }
      : { status: 'held', candidateId: candidate.id, reason: staged.reasons.join('; ') || 'skill_package_staging_rejected' };
  } else {
    const draft = await (await import('./evolution-ontology')).evolveOntologyFromReview(userId,
      { card, episode, review, attempt: card.attempts.length + 1, expectedFingerprint: card.fingerprint },
      { approvalMode: 'manual', taskOwnedDraft: true, runModel: dispatch.runModel });
    result = { status: draft.status === 'awaiting_confirmation' ? 'awaiting_confirmation' : draft.status === 'skipped' ? 'skipped' : draft.status === 'failed' ? 'failed' : 'held',
      ...(draft.candidateId ? { candidateId: draft.candidateId } : {}), ...(draft.reason ? { reason: draft.reason } : {}) };
  }
  await dispatch.assertCurrent();
  if (result.status === 'awaiting_confirmation') await replaceEvolutionCard(userId, { ...card, status: 'awaiting_confirmation', approvalMode: 'manual' });
  await replaceKstarJsonRecord(userId, 'task-review-drafts', { schemaVersion: 1, ownerId: userId, id: draftId,
    episodeId: episode.id, reviewId: review.id, requirementId: episode.requirementId, taskId: episode.taskId,
    decisionRevision, writeLimit: 'draft_only', ...result, updatedAt: new Date().toISOString() });
  return result;
}

/** Explicit one-episode recovery/acceptance entry; never scans history. Existing
 * accepted reviews/user feedback remain authoritative. A stale hold is refreshed. */
export async function reviewTaskOwnedEpisode(userId: string, episodeId: string, options: KstarReviewInferenceOptions = {}) {
  return fileEditLock(kstarRecordPath(userId, 'task-review-drafts', `work-${episodeId}`)).runExclusive(async () => {
    const episode = await readKstarEpisode(userId, episodeId);
    if (!episode) throw new Error('task_review_episode_missing');
    const dispatch = await prepareTaskOwnedReview(userId, episode);
    const reviews = await import('./review-service');
    let review = await reviews.readKstarReview(userId, episode.id);
    if (review && !reusableReviewLesson(review) && !isOperationalReviewReason(review.reason))
      return { episode, review, draft: { status: 'skipped' as const, reason: 'existing_review_preserved' } };
    if (!review || !reusableReviewLesson(review)) {
      const requirement = await readKstarRequirement(userId, episode.requirementId!);
      if (requirement?.prmReview?.source === 'user_feedback' || review?.inferenceMethod === 'user' || review?.reviewStatus === 'rejected') throw new Error('task_review_user_verdict_preserved');
      const inferred = await (await import('./review-inference')).inferKstarReview(userId, episode, { ...options, taskOwnedReview: dispatch });
      await dispatch.assertCurrent();
      review = await reviews.saveKstarReview(userId, episode, { ...inferred.review, reviewState: inferred.reviewState,
        inferenceMethod: inferred.inferenceMethod, needsConfirmation: inferred.needsConfirmation }, { expectedReview: review });
    }
    await appendTaskOwnedKstarEpisodeMembership(userId, episode.id, episode);
    await (await import('./requirement-closure')).closeKstarRequirement(userId, { requirementId: episode.requirementId!, settledReview: review, taskOwnedDraft: true });
    const draft = await continueTaskOwnedDraft(userId, episode, review, dispatch);
    if (draft.candidateId) {
      const id = `ksx-${episode.id}`;
      const existing = await readKstarJsonRecord(userId, 'extraction-runs', id);
      if (existing && (existing.episodeId !== episode.id || existing.reviewId !== review.id
        || !Array.isArray(existing.candidateIds))) throw new Error('task_review_extraction_binding_mismatch');
      await dispatch.assertCurrent();
      await replaceKstarJsonRecord(userId, 'extraction-runs', {
        ...existing, schemaVersion: 1, ownerId: userId, id, episodeId: episode.id, reviewId: review.id,
        candidateIds: [...new Set([...(existing?.candidateIds as string[] || []), draft.candidateId])],
        status: 'created', createdAt: existing?.createdAt || episode.createdAt, updatedAt: new Date().toISOString(),
      });
    }
    return { episode, review, draft };
  });
}
