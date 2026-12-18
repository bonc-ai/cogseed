/** Read-only use of an exact published skill. Frozen approval is distinct from
 * mutable candidate lifecycle and from draft/new-publication grants. No writes,
 * recovery, model work, or persistent permission/cache store. */
import { isDeepStrictEqual } from 'node:util';
import { safeId } from '../../storage';
import { captureSessionAccountGuard } from '../../model/core-agent/session-store';
import { createReadInputProof, type ReadInputProof } from '../../util/read-input-proof';
import { conversationLayout, conversationMessageReadFile } from '../../util/project-layout';
import { cognitionStorePath } from '../cognition_kernel/store';
import { normalizeRecallCaptureReceiptBinding, candidateIdForCaptureKey, type SaveRecallCandidateInput } from '../recall/candidate-service';
import { readRecallJsonRecord } from '../recall/store';
import { recallJsonRecordPath } from '../recall/paths';
import { isAssetScopeAllowed, normalizeAbilityAssetScopePolicy, type AssetScopeContext } from '../recall/scope-policy';
import { cognitionSourceControlSnapshot, isCognitionSourceEnabled } from '../recall/source-control';
import { kstarFormationCaptureKey, kstarFormationPayloadDigest } from '../recall/kstar-formation-provenance';
import { kstarRecordPath } from '../kstar/paths';
import { readKstarEpisode } from '../kstar/episode-store';
import { readKstarReview, isKstarReviewEvolutionReady, isKstarReviewDraftEligible } from '../kstar/review-service';
import { readTaskOwnedSource } from '../kstar/task-owned-review';
import { normalizeCognitionSourceRefsForWrite, cognitionSourceRefKey, type CognitionSourceRef } from '../recall/source-service';
import { readLocatedSource } from '../recall/source-locator';
import { readApprovedSkillVersionSource } from '../skill_evolution/service';
import { readSkillVersionEnvelope, skillVersionsPath, type SkillVersionRecord } from './version-store';

export interface SkillVersionUseContext extends AssetScopeContext {
  /** Host logical identity: missing=unknown, null=verified default space. */
  resolvedWorkspaceId?: string | null;
  conversationId?: string;
  /** Operation-local host task/session/context fence, never serialized. */
  assertCurrent?: () => void;
}
export interface SkillVersionUseAdmission {
  kind: 'legacy' | 'manual' | 'scoped';
  assertCurrent(): void;
}

/** Host-only convenience for registry/runner contexts; the active conversation
 * is read through its owner, never guessed from absent params or filesystem cwd. */
export async function captureSkillUseContext(userId: string, conversationId: string, agentId?: string): Promise<SkillVersionUseContext> {
  const account = captureSessionAccountGuard(userId), inputs = createReadInputProof();
  if (!safeId(conversationId)) throw new Error('skill use conversation unavailable');
  const source = await (await import('../chats')).getConversationSourceSnapshot(userId, conversationId);
  if (!source) throw new Error('skill use conversation unavailable');
  const conversation = source.conversation;
  const assertCurrent = () => { account(); source.assertCurrent(); inputs.assertCurrent(); };
  assertCurrent();
  return { ...(agentId ? { agentId } : {}), conversationId,
    resolvedWorkspaceId: conversation.space_id || null,
    ...(conversation.space_id ? { workspaceId: conversation.space_id } : {}),
    ...(conversation.project_id ? { projectId: conversation.project_id } : {}),
    conversationKind: conversation.kind, assertCurrent };
}

/** Recompute with the original semantic digest owner. The independent receipt
 * retains precisely these original hash inputs, never today's candidate row. */
function readSkillSourcePayload(value: unknown, binding: ReturnType<typeof normalizeRecallCaptureReceiptBinding>,
  snapshot: NonNullable<ReturnType<typeof readApprovedSkillVersionSource>>): SaveRecallCandidateInput {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('skill original source payload unavailable');
  const payload = value as SaveRecallCandidateInput;
  const fields = ['proposalTarget', 'judgment', 'value', 'summary', 'suggestedType', 'suggestedScope',
    'suggestedAction', 'risk', 'uncertainty', 'evidenceSummary', 'applicableWhen', 'forbiddenWhen',
    'spaceId', 'learningSignal', 'learningProvenance', 'ontologyFormation', 'sourceRefs', 'evidenceRefs', 'scopePolicy'];
  if (Object.keys(payload).some(key => !fields.includes(key)) || payload.proposalTarget !== 'skill'
    || typeof payload.judgment !== 'string' || typeof payload.suggestedScope !== 'string'
    || !['template', 'skill_method'].includes(payload.suggestedType)
    || payload.suggestedAction !== undefined && payload.suggestedAction !== 'create'
    || !Array.isArray(payload.sourceRefs) || payload.sourceRefs.length === 0
    || payload.evidenceRefs !== undefined && !Array.isArray(payload.evidenceRefs)
    || payload.ontologyFormation !== undefined
    || !isDeepStrictEqual(normalizeCognitionSourceRefsForWrite(payload.sourceRefs), payload.sourceRefs)
    || payload.evidenceRefs !== undefined && !isDeepStrictEqual(normalizeCognitionSourceRefsForWrite(payload.evidenceRefs), payload.evidenceRefs)
    || !isDeepStrictEqual(normalizeAbilityAssetScopePolicy(payload.scopePolicy), snapshot.scopePolicy)
    || payload.spaceId !== snapshot.spaceId
    || kstarFormationPayloadDigest({ ...payload, kstarProvenance: binding.kstarProvenance }) !== binding.payloadDigest)
    throw new Error('skill original source payload/digest/scope conflict');
  return payload;
}

async function observeTaskSource(userId: string, binding: ReturnType<typeof normalizeRecallCaptureReceiptBinding>,
  inputs: ReadInputProof, guards: Array<() => void>, payload: SaveRecallCandidateInput) {
  const proof = binding.kstarProvenance, origin = binding.sourceContract?.sourceOrigin;
  if (!proof || binding.captureProvenance || proof.target !== 'skill' || !origin || origin.kind !== 'task'
    || !isDeepStrictEqual(proof.sourceOrigin, origin)) throw new Error('skill original task proof unavailable');
  inputs.file(kstarRecordPath(userId, 'evolution-cards', proof.cardId));
  inputs.file(kstarRecordPath(userId, 'tasks', origin.taskId));
  inputs.file(kstarRecordPath(userId, 'requirements', origin.requirementId));
  const card = await (await import('../kstar/evolution-card')).readEvolutionCard(userId, proof.cardId);
  if (!card || card.requirementId !== origin.requirementId || ['blocked', 'superseded'].includes(card.status)
    || proof.episodeIds.some(id => !card.evidence.episodeIds.includes(id))
    || proof.reviewIds.some(id => !card.reviewIds.includes(id))) throw new Error('skill original source card paused or unavailable');
  const sourceSnapshot = await (await import('../chats')).getConversationSourceSnapshot(userId, origin.conversationId);
  if (!sourceSnapshot || (sourceSnapshot.conversation.space_id || null) !== origin.workspaceId
    || (sourceSnapshot.conversation.project_id || undefined) !== origin.projectId)
    throw new Error('skill original conversation scope changed');
  guards.push(sourceSnapshot.assertCurrent);
  const controls: Array<{ ref: Parameters<typeof cognitionSourceControlSnapshot>[1]; snapshot: string }> = [];
  const knownRefs: CognitionSourceRef[] = [], seenReviews = new Set<string>();
  for (const episodeId of proof.episodeIds) {
    inputs.file(kstarRecordPath(userId, 'episodes', episodeId));
    inputs.file(kstarRecordPath(userId, 'reviews', `ksr-${episodeId}`));
    const episode = await readKstarEpisode(userId, episodeId);
    if (!episode || !episode.projectionId || episode.taskId !== origin.taskId || episode.requirementId !== origin.requirementId)
      throw new Error('skill original episode unavailable');
    inputs.file(recallJsonRecordPath(userId, 'projections', episode.projectionId));
    const layout = conversationLayout(userId, origin.conversationId);
    inputs.file(layout.indexFile); inputs.file(layout.metaFile); inputs.file(layout.membersFile);
    inputs.file(conversationMessageReadFile(userId, origin.conversationId));
    // Track the exact original terminal owner before its semantic read. A later
    // stop/abort cannot leave a valid-looking source fence after an await.
    if (episode.sessionKind === 'group_chat' && episode.taskRunId) {
      const runs = await import('../group_chat/run_store');
      inputs.file(runs.runFileOf(userId, origin.conversationId, episode.taskRunId));
      const run = await runs.readRun(userId, origin.conversationId, episode.taskRunId);
      if (!run) throw new Error('skill original Run unavailable');
      guards.push(await (await import('../personal_bot_collaboration')).capturePersonalBotCollaborationAccess(
        userId, origin.conversationId, run, [origin.assistantId]));
    }
    const taskOwners = await import('../cogseed_backend/task-store');
    const taskPaths = await import('../cogseed_backend/paths');
    // Discovery is limited to the original Run. Fence its exact durable task
    // and original claim, never the user-wide directory: creating a new consumer
    // Task must not invalidate an already settled source from another invocation.
    if (episode.sessionKind === 'group_chat') {
      if (!episode.taskRunId) throw new Error('skill original group Run unavailable');
      for (const task of await taskOwners.listCogSeedTasks(userId)) {
        if (task.conversationId !== origin.conversationId || task.groupChatRunId !== episode.taskRunId) continue;
        inputs.file(taskPaths.cogseedTaskFile(userId, task.taskId));
        inputs.file(taskPaths.cogseedRequestClaimFile(userId, task.requestId));
        if (!isDeepStrictEqual(task, await taskOwners.readCogSeedTaskByRequestIdStrict(userId, task.requestId)))
          throw new Error('skill original Run task/claim changed');
      }
    }
    // Native original evidence has its own immutable execution instance; the
    // source reader below validates semantics, while these inputs fence waits.
    if (episode.sessionKind === 'cogseed_runtime') {
      if (!episode.requestId) throw new Error('skill original native request unavailable');
      inputs.file(taskPaths.cogseedRequestClaimFile(userId, episode.requestId));
      const backend = await taskOwners.readCogSeedTaskByRequestIdStrict(userId, episode.requestId);
      if (!backend || backend.ownerId !== userId || backend.requestId !== episode.requestId
        || backend.executionKind !== 'cogseed-native' || backend.kstarTaskId !== origin.taskId
        || backend.kstarRequirementId !== origin.requirementId)
        throw new Error('skill original native backend task unavailable');
      inputs.file(taskPaths.cogseedTaskFile(userId, backend.taskId));
      inputs.file(taskPaths.cogseedSessionFile(userId, backend.sessionId));
      if (backend.kstarForecastId) inputs.file(recallJsonRecordPath(userId, 'world-model-forecasts', backend.kstarForecastId));
      if (backend.executionKind === 'cogseed-native') {
        const instances = await import('../kstar/execution-instance-store');
        const execution = await import('../kstar/execution-instance-service');
        const runId = execution.executionRunIdForRequest(backend.requestId);
        inputs.file(kstarRecordPath(userId, instances.ACTIVE_INSTANCE_COLLECTION, instances.activeInstanceRecordId(runId)));
        const active = await instances.readActiveExecutionInstance(userId, runId);
        if (!active) throw new Error('skill original native instance unavailable');
        inputs.file(kstarRecordPath(userId, instances.INSTANCE_COLLECTION, active.instance.instanceId));
        if (!episode.taskRunId) throw new Error('skill original native Run unavailable');
        const runtime = await import('../cogseed_runtime/store');
        inputs.file(runtime.runtimeRunMetaFile(userId, episode.taskRunId));
        inputs.file(runtime.runtimeRunEventsFile(userId, episode.taskRunId));
      }
    }
    const owned = await readTaskOwnedSource(userId, episode, { requireSourceOrigin: true });
    const review = await readKstarReview(userId, episodeId);
    if (!owned.sourceOrigin || !isDeepStrictEqual({ ...owned.sourceOrigin, episodeIds: origin.episodeIds }, origin)
      || !isDeepStrictEqual(owned.sourceOrigin.episodeIds, [episodeId]) || !review || !proof.reviewIds.includes(review.id)
      || !(isKstarReviewEvolutionReady(review)
        || (proof.approvalMode === 'auto' || proof.taskOwnedDraft === true) && isKstarReviewDraftEligible(review)))
      throw new Error('skill original source/review differs from approved proof');
    seenReviews.add(review.id);
    knownRefs.push({ kind: 'execution_evaluation', subtype: 'execution', taxonomyVersion: 2, id: episodeId },
      ...owned.sourceRefs, ...owned.guardInputs.sourceRefs);
    for (const ref of owned.guardInputs.sourceRefs) {
      const snapshot = cognitionSourceControlSnapshot(userId, ref);
      if (ref.degraded || !await isCognitionSourceEnabled(userId, ref)) throw new Error('skill original source paused or unavailable');
      controls.push({ ref, snapshot });
    }
  }
  if (proof.reviewIds.some(id => !seenReviews.has(id))) throw new Error('skill original review membership changed');
  // Each key uses its own original payload. Do not borrow a merged candidate's
  // evidence union or accept a plausible hash without a current source owner.
  const refs = normalizeCognitionSourceRefsForWrite([...payload.sourceRefs, ...(payload.evidenceRefs || payload.sourceRefs)]);
  for (const ref of refs) {
    if (!knownRefs.some(known => cognitionSourceRefKey(known) === cognitionSourceRefKey(ref)))
      throw new Error('skill original payload source membership conflict');
    const snapshot = cognitionSourceControlSnapshot(userId, ref);
    if (ref.degraded || !await isCognitionSourceEnabled(userId, ref)) throw new Error('skill original payload source paused');
    controls.push({ ref, snapshot });
    if (ref.locator) {
      const parent = await (await import('../chats')).getConversationSourceSnapshot(userId, ref.locator.conversationId);
      if (!parent || (parent.conversation.space_id || null) !== origin.workspaceId
        || (parent.conversation.project_id || undefined) !== origin.projectId)
        throw new Error('skill original payload parent scope conflict');
      guards.push(parent.assertCurrent);
      inputs.file(conversationMessageReadFile(userId, ref.locator.conversationId));
      if (ref.locator.attachmentName) {
        const attachments = await import('../chat_attachments');
        await attachments.warmConversationSpace(userId, ref.locator.conversationId);
        const resolved = attachments.resolveAttachmentAbsPath(userId, ref.locator.conversationId, ref.locator.attachmentName);
        if (!resolved.ok) throw new Error('skill original payload attachment unavailable');
        inputs.file(resolved.absPath);
      }
      if ((await readLocatedSource(userId, ref)).state !== 'available') throw new Error('skill original payload content unavailable or changed');
    } else if (!(ref.kind === 'execution_evaluation' && proof.episodeIds.includes(ref.id))
      && !(ref.kind === 'conversation' && ref.subtype === 'session' && ref.id === origin.conversationId)) {
      throw new Error('skill supplementary original source read fence unavailable');
    }
  }
  guards.push(() => {
    if (controls.some(({ ref, snapshot }) => cognitionSourceControlSnapshot(userId, ref) !== snapshot))
      throw new Error('skill original source control changed');
  });
}

/** Exact record is re-read from its original ledger, never trusted from caller.
 * This grants no publication and never reads current mutable candidate status,
 * expiry or whole-candidate hash. Caller must fence its host context too. */
export async function assertSkillVersionUse(userId: string, skillId: string, requested: SkillVersionRecord,
  context: SkillVersionUseContext = {}): Promise<SkillVersionUseAdmission> {
  // Capture before the first await even when old manual callers have no active
  // account. A failed capture cannot later heal into scoped source authority.
  let account: () => void;
  try { account = captureSessionAccountGuard(userId); }
  catch (error) { account = () => { throw error; }; }
  const inputs = createReadInputProof();
  if (!safeId(skillId) || !safeId(requested.revisionId)) throw new Error('skill exact version unavailable');
  inputs.file(skillVersionsPath(userId, skillId));
  const envelope = await readSkillVersionEnvelope(userId, skillId);
  const records = envelope.records.filter(record => record.revisionId === requested.revisionId
    && record.version === requested.version && record.manifestHash === requested.manifestHash);
  if (records.length !== 1 || !isDeepStrictEqual(records[0].source, requested.source))
    throw new Error('skill exact version/source conflict');
  const record = records[0], guards: Array<() => void> = [];
  let scoped = false;
  const assertCurrent = () => { if (scoped) account(); context.assertCurrent?.(); inputs.assertCurrent(); for (const guard of guards) guard(); };
  const snapshot = readApprovedSkillVersionSource(userId, skillId, record, inputs);
  if (!snapshot) {
    assertCurrent();
    return { kind: record.source.kind === 'manual_edit' || record.source.evolutionMode === 'human' ? 'manual' : 'legacy', assertCurrent };
  }
  scoped = true; account();
  inputs.file(cognitionStorePath(userId));
  for (const [key, rawBinding] of Object.entries(snapshot.captureReceiptBindings)) {
    const binding = normalizeRecallCaptureReceiptBinding(rawBinding), origin = binding.sourceContract?.sourceOrigin;
    if (!origin || context.agentId !== origin.assistantId || context.resolvedWorkspaceId === undefined
      || context.resolvedWorkspaceId !== origin.workspaceId
      || (context.workspaceId !== undefined && context.workspaceId !== (origin.workspaceId ?? undefined))
      || origin.projectId !== undefined && context.projectId !== origin.projectId
      || !isAssetScopeAllowed(snapshot.scopePolicy, { ...context, workspaceId: context.resolvedWorkspaceId ?? undefined }))
      throw new Error('skill source scope does not allow this actor/space/project');
    inputs.file(recallJsonRecordPath(userId, 'capture-candidate-receipts', candidateIdForCaptureKey(key)));
    const receipt = await readRecallJsonRecord(userId, 'capture-candidate-receipts', candidateIdForCaptureKey(key));
    if (!receipt || receipt.ownerId !== userId || receipt.captureKey !== key || receipt.candidateId !== snapshot.candidateId
      || !isDeepStrictEqual(normalizeRecallCaptureReceiptBinding(receipt), binding))
      throw new Error('skill original paired source receipt unavailable or changed');
    if (!binding.kstarProvenance || kstarFormationCaptureKey(binding.kstarProvenance) !== key)
      throw new Error('skill original full source proof unsupported');
    const payload = readSkillSourcePayload(receipt.sourcePayload, binding, snapshot);
    await observeTaskSource(userId, binding, inputs, guards, payload);
  }
  assertCurrent();
  return { kind: 'scoped', assertCurrent };
}
