/** Consume factual intake through the existing episode/review/card/candidate
 * chain. No producer, quota mutation, model, timer or publication. All public
 * reconciliation is explicit and retryable; immutable reference/intake bytes
 * stay untouched. The accepted submission owns the optional consumer state.
 * Continuations retain facts but cannot attribute a resumed native run to the
 * original frozen request. A local run-request id is never a native receipt.
 */
import { createLogger } from '../../logger';
import { fileEditLock } from '../../util/locks';
import { readCogSeedTaskByRequestId } from '../cogseed_backend/task-store';
import { readRuntimeRunMeta, readRuntimeRunEvents } from '../cogseed_runtime/store';
import { readContextProjection } from '../recall/context-projection';
import { readRecallCaptureSettings } from '../recall/capture-settings';
import { readKstarFormationReceipt } from '../recall/kstar-formation-provenance';
import { validateHostExecutionOrigin } from './host-execution-origin';
import { readActiveExecutionInstance } from './execution-instance-store';
import { executionRunIdForRequest } from './execution-instance-service';
import type { KstarExecutionOrigin } from './execution-contract';
import { formationReferenceId, loadFormationReference } from './formation-adapter';
import { readFormationSubmission, writeFormationSubmission, formationReferenceHash, formationSubmissionPath, type FormationConsumerState } from './formation-submission-store';
import { readProductionFormationDrafts } from './formation-receiver';
import { readKstarEpisode, compareAndPatchKstarEpisodeAssociation } from './episode-store';
import { readKstarRequirement, appendNativeKstarEpisodeMembership } from './requirement-store';
import { readKstarReview } from './review-service';
import { evolutionCardId, readEvolutionCard } from './evolution-card';
import type { KstarEpisodeRecord } from './types';

const log = createLogger('kstar.formation-consumer');
type Reason = FormationConsumerState['reason'];
type NativeBinding = { requestId: string; runtimeSessionId: string; runtimeRunId: string; instanceId?: string };
type NativeResolution = { status: 'bound'; origin: KstarExecutionOrigin; taskId: string }
  | { status: 'pending' | 'held'; reason: Reason };

/** Durable host request owner + frozen instance + native meta AND terminal
 * event. Neither trace/model metadata nor same-session coincidence suffices.
 * The current host runtime pointer must agree; a saved binding never silently
 * follows a later native run (including another launch of the same request).
 */
export async function resolveNativeFormationOrigin(userId: string, input: NativeBinding): Promise<NativeResolution> {
  try {
    const host = await readCogSeedTaskByRequestId(userId, input.requestId);
    if (!host || host.ownerId !== userId || host.requestId !== input.requestId || host.runtimeSessionId !== input.runtimeSessionId)
      return { status: 'held', reason: 'host_binding_invalid' };
    if (host.lastResumeRequestId !== undefined) return { status: 'held', reason: 'continuation_origin_unsettled' };
    const active = await readActiveExecutionInstance(userId, executionRunIdForRequest(input.requestId));
    if (!active || active.instance.taskId !== host.taskId || input.instanceId !== undefined && active.instance.instanceId !== input.instanceId)
      return { status: 'held', reason: 'host_binding_invalid' };
    const instance = active.instance;
    if (instance.continuation) return { status: 'held', reason: 'continuation_origin_unsettled' };
    const origin = instance.kstarOrigin;
    if (!origin) return { status: 'held', reason: 'origin_missing' };
    if (!await validateHostExecutionOrigin(userId, host, origin)) return { status: 'held', reason: 'origin_stale_or_foreign' };
    if (!host.runtimeRunId) return { status: 'pending', reason: 'runtime_evidence_pending' };
    if (host.runtimeRunId !== input.runtimeRunId) return { status: 'held', reason: 'runtime_binding_changed' };
    const meta = await readRuntimeRunMeta(userId, input.runtimeRunId);
    if (!meta || meta.status === 'running') return { status: 'pending', reason: 'runtime_evidence_pending' };
    const events = await readRuntimeRunEvents(userId, input.runtimeRunId);
    if (meta.run_id !== input.runtimeRunId || meta.request_id !== input.requestId || meta.runtime_session_id !== input.runtimeSessionId
      || !['completed', 'failed', 'cancelled'].includes(meta.status)
      || events.some(e => !e || e.request_id !== input.requestId || e.runtime_session_id !== input.runtimeSessionId
        || e.metadata?.runtime_run_id !== input.runtimeRunId)) return { status: 'held', reason: 'runtime_binding_invalid' };
    const terminal = [...events].reverse().find(e => e.type === 'result' || e.type === 'error');
    if (!terminal) return { status: 'pending', reason: 'runtime_evidence_pending' };
    if (terminal.status !== meta.status) return { status: 'held', reason: 'runtime_binding_invalid' };
    return { status: 'bound', origin, taskId: host.taskId };
  } catch { return { status: 'held', reason: 'runtime_binding_invalid' }; }
}

/** Closure decorates only a trusted native episode. Missing evidence retains
 * the factual undecorated episode. Membership is appended after persistence.
 */
export async function bindNativeFormationEpisode(userId: string, episode: KstarEpisodeRecord): Promise<KstarEpisodeRecord> {
  if (!episode.requestId || !episode.runtimeSessionId || !episode.taskRunId) return episode;
  const resolved = await resolveNativeFormationOrigin(userId, { requestId: episode.requestId,
    runtimeSessionId: episode.runtimeSessionId, runtimeRunId: episode.taskRunId });
  if (resolved.status !== 'bound') return episode;
  const o = resolved.origin;
  const projection = await readContextProjection(userId, o.projectionId, { preserveSourceBindings: true });
  return { ...episode, taskId: o.kstarTaskId, requirementId: o.requirementId, projectionId: o.projectionId,
    ...(o.forecastId === undefined ? {} : { forecastId: o.forecastId }),
    // The old runtime builder records the native run as a taxonomy-1
    // execution pointer. Its canonical source is this exact persisted episode;
    // taskRunId retains the native identity. Other evidence is never upgraded
    // or discarded to evade the owning source verifier.
    evidenceRefs: episode.evidenceRefs.map(ref => ref.kind === 'execution' && ref.id === episode.taskRunId
      ? { kind: 'execution_evaluation' as const, taxonomyVersion: 2, subtype: 'execution' as const, id: episode.id, title: ref.title } : ref),
    s: { ...episode.s, ...(projection.workspaceId === undefined ? {} : { workspaceId: projection.workspaceId }) } };
}

/** Explicit recovery/manual entry. Failure never retries intake or spends a
 * quota unit. Consumer identity, once known, is pinned even on a held result.
 */
export async function reconcileFormationReference(userId: string, referenceId: string): Promise<FormationConsumerState> {
  return fileEditLock(formationSubmissionPath(userId, referenceId) + '.consumer').runExclusive(async () => {
    const settings = await readRecallCaptureSettings(userId);
    const draftAuthorized = settings.kstarDraftsEnabled === true && !!settings.kstarDraftGrantEpoch;
    const submission = await readFormationSubmission(userId, referenceId);
    if (submission?.phase !== 'accepted') return { status: 'pending', reason: 'intake_pending', draftAuthorized };
    const previous = submission.consumer;
    const pinned = previous ? Object.fromEntries(['runtimeRunId', 'episodeId', 'cardId', 'reviewId', 'captureKey', 'sourceRevision']
      .filter(k => previous[k as keyof FormationConsumerState] !== undefined).map(k => [k, previous[k as keyof FormationConsumerState]])) : {};
    const save = async (state: FormationConsumerState): Promise<FormationConsumerState> => {
      await writeFormationSubmission(userId, { ...submission, consumer: state });
      return state;
    };
    const result = (status: 'held' | 'pending', reason: Reason) => save({ ...pinned, status, reason, draftAuthorized });
    const loaded = await loadFormationReference(userId, referenceId);
    if (!loaded.ok || formationReferenceHash(loaded.value.reference) !== submission.referenceHash) return result('held', 'host_binding_invalid');
    const ref = loaded.value.reference;
    if (ref.continuation) return result('held', 'continuation_origin_unsettled');
    const origin = ref.kstarOrigin;
    if (!origin) return result('held', 'origin_missing');
    const host = await readCogSeedTaskByRequestId(userId, origin.requestId);
    if (!host || host.taskId !== ref.taskId) return result('held', 'host_binding_invalid');
    const runtimeRunId = previous?.runtimeRunId ?? host.runtimeRunId;
    if (!runtimeRunId) return result('pending', 'runtime_evidence_pending');
    const resolved = await resolveNativeFormationOrigin(userId, { requestId: origin.requestId, runtimeSessionId: origin.runtimeSessionId,
      runtimeRunId, instanceId: ref.instanceId });
    if (resolved.status !== 'bound') return result(resolved.status, resolved.reason);
    if (formationReferenceHash(resolved.origin) !== formationReferenceHash(origin)) return result('held', 'origin_stale_or_foreign');
    const episodeId = `kse-${runtimeRunId}`;
    Object.assign(pinned, { runtimeRunId, episodeId });
    let episode = await readKstarEpisode(userId, episodeId);
    if (!episode) return result('pending', 'episode_pending');
    // Explicit repair of a factual closure that preceded durable host evidence.
    // A partially/foreign-associated episode is held, never overwritten.
    if (episode.taskId === undefined && episode.requirementId === undefined && episode.projectionId === undefined
      && episode.taskRunId === runtimeRunId && episode.requestId === origin.requestId && episode.runtimeSessionId === origin.runtimeSessionId) {
      const associated = await bindNativeFormationEpisode(userId, episode);
      if (associated.requirementId) {
        const saved = await compareAndPatchKstarEpisodeAssociation(userId, episode, {
          taskId: associated.taskId, requirementId: associated.requirementId, projectionId: associated.projectionId,
          ...(associated.forecastId === undefined ? {} : { forecastId: associated.forecastId }),
          evidenceRefs: associated.evidenceRefs, s: associated.s,
        });
        if (!saved) return result('held', 'episode_binding_invalid');
        episode = saved;
      }
    }
    if (episode.taskRunId !== runtimeRunId || episode.requestId !== origin.requestId || episode.runtimeSessionId !== origin.runtimeSessionId
      || episode.taskId !== origin.kstarTaskId || episode.requirementId !== origin.requirementId || episode.projectionId !== origin.projectionId)
      return result('held', 'episode_binding_invalid');
    // Always retry the owning append AFTER exact host/native/episode checks.
    // Either normal closure or explicit repair may have persisted this exact
    // association and stopped before its separate requirement write.
    await appendNativeKstarEpisodeMembership(userId, episode.id, episode);
    const requirement = await readKstarRequirement(userId, origin.requirementId);
    if (!requirement?.episodeIds.includes(episodeId)) return result('held', 'episode_binding_invalid');
    const review = await readKstarReview(userId, episodeId);
    if (!review || review.reviewStatus === 'pending' || review.reviewState === undefined || review.needsConfirmation === true)
      return result('pending', 'review_confirmation_pending');
    if (review.reviewStatus !== 'confirmed' || review.reviewState !== 'confirmed') return result('held', 'review_unusable');
    const cardId = evolutionCardId(origin.requirementId);
    const card = await readEvolutionCard(userId, cardId);
    if (!card) return result('pending', 'evolution_card_pending');
    Object.assign(pinned, { cardId, reviewId: review.id });
    const receipt = await readKstarFormationReceipt(userId, { cardId, episodeId, reviewId: review.id,
      target: ['skill_gap', 'template_gap'].includes(review.attribution) ? 'skill' : 'ontology', expectedCaptureKey: previous?.captureKey });
    // Preserve the original key/revision on stale evidence. It is a historical
    // association, never a successful current receipt or permission to write.
    if (receipt.captureKey && !previous?.captureKey) Object.assign(pinned, { captureKey: receipt.captureKey, sourceRevision: receipt.sourceRevision });
    return save({ ...pinned, ...receipt, ...(previous?.captureKey ? { captureKey: previous.captureKey, sourceRevision: previous.sourceRevision } : {}) });
  });
}

/** Exact episode → request owner → formation reference routing. This only
 * locates an accepted submission; reconcileFormationReference remains the
 * authority for frozen source/native/pinned receipt validation. The completion
 * marker can lag intake, so its absent reference is located through the SAME
 * persisted request instance and canonical public reference-id function used by
 * capture. No requirement reverse host or conversation/current requirement.
 */
async function reconcileEpisodeFormationReferences(userId: string, requirementId: string, episodeIds?: string[]): Promise<void> {
  const requirement = await readKstarRequirement(userId, requirementId);
  if (!requirement) return;
  const seen = new Set<string>();
  for (const id of new Set(episodeIds ?? requirement.episodeIds)) {
    if (!requirement.episodeIds.includes(id)) continue;
    try {
      const episode = await readKstarEpisode(userId, id);
      if (!episode || episode.requirementId !== requirementId || episode.taskId !== requirement.taskId
        || !episode.requestId || !episode.runtimeSessionId || !episode.taskRunId) continue;
      const host = await readCogSeedTaskByRequestId(userId, episode.requestId);
      if (!host || host.requestId !== episode.requestId || host.runtimeSessionId !== episode.runtimeSessionId
        || host.lastResumeRequestId !== undefined) continue;
      const active = await readActiveExecutionInstance(userId, executionRunIdForRequest(episode.requestId));
      const instance = active?.instance, origin = instance?.kstarOrigin;
      if (!instance || instance.taskId !== host.taskId || instance.continuation || !origin
        || origin.requestId !== episode.requestId || origin.runtimeSessionId !== episode.runtimeSessionId
        || origin.kstarTaskId !== episode.taskId || origin.requirementId !== requirementId
        || origin.projectionId !== episode.projectionId) continue;
      const canonicalReferenceId = formationReferenceId(instance.instanceId);
      const marker = host.formationCapture;
      if (marker && (marker.requestId !== episode.requestId
        || marker.referenceId !== undefined && marker.referenceId !== canonicalReferenceId)) continue;
      const referenceId = marker?.referenceId ?? canonicalReferenceId;
      if (seen.has(referenceId)) continue;
      seen.add(referenceId);
      const submission = await readFormationSubmission(userId, referenceId);
      if (submission?.phase !== 'accepted') continue;
      // Existing pinned consumer evidence never follows a later native run.
      if (submission.consumer?.episodeId !== undefined && submission.consumer.episodeId !== episode.id
        || submission.consumer?.runtimeRunId !== undefined && submission.consumer.runtimeRunId !== episode.taskRunId) continue;
      await reconcileFormationReference(userId, referenceId);
    } catch {
      // One affected record failure must not prevent another affected run or
      // alter the owning candidate/card/native result. No history fallback.
      log.warn('formation episode consumer deferred', { episodeId: id });
    }
  }
}

/** Routine card callers name the requirement; candidate/native callers also
 * name their exact contributing episodes. Work is scoped BEFORE reference
 * reads and never opens intake ledgers. Only an explicit no-scope/manual call
 * reconstructs all accepted historical references, including facts not yet
 * reachable through requirement membership. Neither path retries admission.
 */
export async function reconcileAcceptedFormationReferences(userId: string, requirementId?: string, episodeIds?: string[]): Promise<void> {
  if (requirementId !== undefined) return reconcileEpisodeFormationReferences(userId, requirementId, episodeIds);
  const drafts = await readProductionFormationDrafts(userId);
  for (const draft of drafts) {
    const loaded = await loadFormationReference(userId, draft.referenceId);
    if (!loaded.ok) continue;
    await reconcileFormationReference(userId, draft.referenceId).catch(() => {
      log.warn('formation consumer reconciliation held', { referenceId: draft.referenceId });
    });
  }
}
