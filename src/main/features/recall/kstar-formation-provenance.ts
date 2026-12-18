/**
 * KSTAR 候选来源证明：persisted evolution card 绑定候选来源；draft grant 仅授权候选草稿。
 *
 * 不能用 captureKey 前缀冒充：这里读 card、requirement、episode、review，
 * 逐项核对 id 和归属后才放行。验证只读，不写任何状态。
 */
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { normalizeLearningSourceOrigin, normalizeAutomaticLearningSourceContract, type AutomaticLearningSourceContractV1, type TaskLearningSourceOriginV1 } from './learning-source-origin';
import type { RecallCaptureProvenance } from './capture-provenance';
import { fileEditLock } from '../../util/locks';
import { withCognitionTransition } from '../cognition_bridge';
import { getConversation, withConversationSourceConsistency } from '../chats';
import { kstarRecordPath } from '../kstar/paths';
import { readKstarRequirement, readKstarTask } from '../kstar/requirement-store';
import { readContextProjection } from './context-projection';
import { readRecallCaptureSettings, withRecallAutoApprovalLock } from './capture-settings';
import { cognitionSourceControlSnapshot, isCognitionSourceEnabled } from './source-control';
import { cognitionMessageSourceId } from './source-identity';
import { cognitionMessageSourceRef, readLocatedMessage, readLocatedSource } from './source-locator';
import { readCognitionSourceBaselines } from './source-catalog';
import { cognitionSourceRefKey, normalizeCognitionSourceRefsForWrite, type CognitionSourceRef } from './source-service';
import { recallJsonRecordPath } from './paths';
import { normalizeAbilityAssetScopePolicy } from './scope-policy';
import { normalizeOntologyFormationPlan, validateOntologyFormationScope } from './ontology-formation';
import { safeId } from '../../storage';
import { evolutionCardId, readEvolutionCard } from '../kstar/evolution-card';
import { readKstarEpisode } from '../kstar/episode-store';
import { isKstarReviewDraftEligible, isKstarReviewEvolutionReady, readKstarReview } from '../kstar/review-service';
import type { KstarEpisodeRecord, KstarReviewRecord } from '../kstar/types';
import type { RecallCandidateRecord, SaveRecallCandidateInput } from './candidate-service';

export interface KstarFormationProvenance {
  schemaVersion: 1;
  cardId: string;
  requirementId: string;
  episodeIds: string[];
  reviewIds: string[];
  attempt: number;
  target: 'ontology' | 'skill';
  createdAt: string;
  /** Absent on legacy records. A revision is an invalidation token, never authority. */
  sourceRevision?: string;
  /** Explicit draft-only source grant, independent of the source revision. */
  grantEpoch?: string;
  cardFingerprint?: string;
  /** Draft-mode evidence: the review is still pending confirmation; all staged
   * ontology and skill drafts wait for explicit user approval. */
  draftPendingReviewConfirmation?: true;
  /** Task-time evolution commits without a user approval step; nightly never sets it. */
  approvalMode?: 'auto';
  /** Host-validated terminal-task draft policy; never permanent-write authority. */
  taskOwnedDraft?: true;
  /** Optional on legacy reads. Shape/domain binding only; original source
   * owners remain responsible for validating task/actor/scope authority. */
  sourceOrigin?: TaskLearningSourceOriginV1;
}

/** Stable authorization epoch for task-time automatic evolution. Revocation is
 * controlled by the background-learning switch, not by the nightly draft toggle. */
export function kstarAutoGrantEpoch(userId: string): string {
  const hash = createHash('sha256').update(`kstar-auto:${userId}`).digest('hex');
  return `${hash.slice(0, 8)}-${hash.slice(8, 12)}-${hash.slice(12, 16)}-${hash.slice(16, 20)}-${hash.slice(20, 32)}`;
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function isSafeStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.length > 0
    && value.every((row) => isNonEmptyString(row) && safeId(row));
}

export function normalizeKstarFormationProvenance(value: unknown): KstarFormationProvenance | undefined {
  if (value === undefined) return undefined;
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('malformed kstar provenance');
  const record = value as Record<string, unknown>;
  if (record.schemaVersion !== 1
    || !isNonEmptyString(record.cardId) || !safeId(record.cardId)
    || !isNonEmptyString(record.requirementId) || !safeId(record.requirementId)
    || !isSafeStringArray(record.episodeIds)
    || !isSafeStringArray(record.reviewIds)
    || !Number.isInteger(record.attempt) || Number(record.attempt) < 1
    || (record.target !== 'ontology' && record.target !== 'skill')
    || !isNonEmptyString(record.createdAt)) {
    throw new Error('malformed kstar provenance');
  }
  for (const field of ['sourceRevision', 'cardFingerprint'] as const) {
    if (record[field] !== undefined && (typeof record[field] !== 'string' || !/^[a-f0-9]{64}$/.test(record[field] as string)))
      throw new Error('malformed kstar provenance revision');
  }
  if (record.grantEpoch !== undefined && (typeof record.grantEpoch !== 'string' || !/^[a-f0-9-]{36}$/.test(record.grantEpoch)))
    throw new Error('malformed kstar provenance grant');
  if (record.draftPendingReviewConfirmation !== undefined
    && (record.draftPendingReviewConfirmation !== true
      || (record.target !== 'ontology' && record.target !== 'skill')))
    throw new Error('malformed kstar provenance draft');
  if (record.taskOwnedDraft !== undefined && (record.taskOwnedDraft !== true || record.approvalMode !== undefined))
    throw new Error('task-owned drafts cannot authorize automatic publication');
  if (record.approvalMode !== undefined && record.approvalMode !== 'auto')
    throw new Error('malformed kstar provenance approval mode');
  const sourceOrigin = normalizeLearningSourceOrigin(record.sourceOrigin);
  const episodeIds = [...new Set(record.episodeIds as string[])];
  if (sourceOrigin && (sourceOrigin.kind !== 'task' || sourceOrigin.requirementId !== record.requirementId
    || sourceOrigin.episodeIds.length !== episodeIds.length
    || !sourceOrigin.episodeIds.every(id => episodeIds.includes(id))))
    throw new Error('KSTAR source origin domain or requirement/episode mismatch');
  return {
    schemaVersion: 1,
    cardId: String(record.cardId),
    requirementId: String(record.requirementId),
    episodeIds,
    reviewIds: [...new Set(record.reviewIds as string[])],
    attempt: Number(record.attempt),
    target: record.target,
    createdAt: String(record.createdAt),
    ...(record.sourceRevision !== undefined ? { sourceRevision: record.sourceRevision as string } : {}),
    ...(record.grantEpoch !== undefined ? { grantEpoch: record.grantEpoch as string } : {}),
    ...(record.cardFingerprint !== undefined ? { cardFingerprint: record.cardFingerprint as string } : {}),
    ...(record.draftPendingReviewConfirmation === true ? { draftPendingReviewConfirmation: true as const } : {}),
    ...(record.approvalMode === 'auto' ? { approvalMode: 'auto' as const } : {}),
    ...(record.taskOwnedDraft === true ? { taskOwnedDraft: true as const } : {}),
    ...(sourceOrigin?.kind === 'task' ? { sourceOrigin } : {}),
  };
}

export interface VerifyKstarFormationOptions {
  newWrite?: boolean;
  committed?: boolean;
  publication?: boolean;
  /** Internal pre-check only: omit the review-verdict gate so a draft can be
   * validated before its review is confirmed. Promotion always runs without it. */
  pendingDraftReview?: boolean;
}

/** Source/grant admission and historical verification. Fresh action/baseline
 * reduction is a separate bottom-save phase, after exact receipt recovery. */
export async function verifyKstarFormationCandidate(
  userId: string,
  input: SaveRecallCandidateInput | RecallCandidateRecord,
  options: VerifyKstarFormationOptions = {},
): Promise<KstarFormationProvenance> {
  const provenance = normalizeKstarFormationProvenance(input.kstarProvenance);
  if (!provenance) throw new Error('KSTAR formation provenance is required');
  if (provenance.cardId !== evolutionCardId(provenance.requirementId)) {
    throw new Error('KSTAR formation card identity mismatch');
  }
  if ('ownerId' in input && input.ownerId !== userId) throw new Error('KSTAR formation owner mismatch');
  if ('id' in input && !safeId(input.id)) throw new Error('invalid KSTAR formation candidate id');
  if (input.proposalTarget !== provenance.target) throw new Error('KSTAR formation target mismatch');
  if (provenance.target === 'ontology' && (!input.ontologyFormation || input.targetAssetId || input.targetVersionUsed)) {
    throw new Error('KSTAR ontology formation requires an independent ontology plan');
  }
  if (provenance.target === 'skill'
    && input.suggestedType !== 'template' && input.suggestedType !== 'skill_method') {
    throw new Error('KSTAR skill formation requires a template or skill_method candidate');
  }
  if (input.learningProvenance?.episodeId
    && !provenance.episodeIds.includes(input.learningProvenance.episodeId)) {
    throw new Error('KSTAR formation episode mismatch');
  }
  if (options.newWrite || options.publication) {
    if (!provenance.sourceRevision || !provenance.cardFingerprint
      || (provenance.draftPendingReviewConfirmation !== true && !provenance.grantEpoch))
      throw new Error('legacy KSTAR proof lacks source revision or draft grant');
    const current = await currentFormationSource(userId, provenance, options.publication ? 'publication' : 'new_write');
    if (!current.draftAuthorized) throw new Error('KSTAR explicit draft grant unavailable');
    if (current.provenance.sourceRevision !== provenance.sourceRevision) throw new Error('KSTAR source revision changed');
    if (current.provenance.grantEpoch !== provenance.grantEpoch) throw new Error('KSTAR draft grant changed');
    if (input.captureKey !== kstarFormationCaptureKey(provenance)) throw new Error('KSTAR capture identity mismatch');
    if (input.learningProvenance && (input.learningProvenance.projectionId !== current.episode.projectionId
      || input.learningProvenance.episodeId !== current.episode.id)) throw new Error('KSTAR learning projection mismatch');
    const policy = normalizeAbilityAssetScopePolicy(input.scopePolicy);
    // Every NEW automatic KSTAR write needs actual original source, regardless
    // of caller taskOwnedDraft/approval flags or a plausible origin shape.
    // Historical committed/read verification stays on the separate path below.
    const origin = current.provenance.sourceOrigin;
    if (!origin || canonical(provenance.sourceOrigin) !== canonical(origin)
      || canonical(policy?.agentIds) !== canonical([origin.assistantId])
      || input.spaceId !== (origin.workspaceId || undefined)
      || canonical(policy?.workspaceIds) !== canonical(origin.workspaceId === null ? undefined : [origin.workspaceId])
      || canonical(policy?.projectIds) !== canonical(origin.projectId ? [origin.projectId] : undefined))
      throw new Error('KSTAR task source origin or scope mismatch');
    if (current.workspaceId && (input.spaceId !== current.workspaceId || JSON.stringify(policy?.workspaceIds) !== JSON.stringify([current.workspaceId]))
      || current.projectId && JSON.stringify(policy?.projectIds) !== JSON.stringify([current.projectId])) throw new Error('KSTAR source scope mismatch');
    const sources = new Map(current.sourceRefs.map(ref => [cognitionSourceRefKey(ref), ref]));
    // Check the two lists independently: union normalization can conceal a
    // conflicting evidence version behind an earlier same-ID source ref.
    const refs = [...normalizeCognitionSourceRefsForWrite(input.sourceRefs || []),
      ...normalizeCognitionSourceRefsForWrite(input.evidenceRefs || input.sourceRefs || [])];
    if (!refs.length || refs.some(ref => {
      const source = sources.get(cognitionSourceRefKey(ref));
      return !source || ref.degraded || ref.sourceVersion !== source.sourceVersion || canonical(ref.locator) !== canonical(source.locator);
    })) throw new Error('KSTAR candidate evidence is not bound to current source version/locator');
    return provenance;
  }
  const card = await readEvolutionCard(userId, provenance.cardId);
  if (!card) throw new Error('KSTAR evolution card not found');
  if (card.requirementId !== provenance.requirementId) throw new Error('KSTAR evolution card requirement mismatch');
  if (!provenance.reviewIds.every((reviewId) => card.reviewIds.includes(reviewId))) {
    throw new Error('KSTAR evolution card review mismatch');
  }
  if (!provenance.episodeIds.every((episodeId) => card.evidence.episodeIds.includes(episodeId))) {
    throw new Error('KSTAR evolution card episode mismatch');
  }
  for (const episodeId of provenance.episodeIds) {
    const episode = await readKstarEpisode(userId, episodeId);
    if (!episode || (episode.requirementId && episode.requirementId !== provenance.requirementId)) {
      throw new Error('KSTAR formation episode unavailable');
    }
  }
  const storedReviewIds = new Set<string>();
  for (const episodeId of provenance.episodeIds) {
    const review = await readKstarReview(userId, episodeId);
    if (review) storedReviewIds.add(review.id);
  }
  if (!provenance.reviewIds.every((reviewId) => storedReviewIds.has(reviewId))) {
    throw new Error('KSTAR formation review unavailable');
  }
  if (provenance.draftPendingReviewConfirmation === true && options.pendingDraftReview !== true) {
    for (const episodeId of provenance.episodeIds) {
      const review = await readKstarReview(userId, episodeId);
      if (!review || !provenance.reviewIds.includes(review.id) || !isKstarReviewEvolutionReady(review)) {
        throw new Error('KSTAR draft requires an accepted review before promotion');
      }
    }
  }
  if (options.committed && 'status' in input
    && !['confirmed', 'integrated'].includes(String(input.status))) {
    throw new Error('KSTAR formation candidate is not committed');
  }
  return provenance;
}


/** Fresh plan admission only. The bottom writer calls this AFTER its own
 * exact source/payload receipt lookup misses, while transition, source and
 * candidate owners remain held. A caller replay marker cannot select this
 * phase. Source/grant verification also runs before any receipt is recovered.
 */
export async function verifyFreshKstarFormationPlan(
  userId: string,
  input: SaveRecallCandidateInput,
  provenance: KstarFormationProvenance,
): Promise<void> {
  if (!input.ontologyFormation) return;
  const current = await currentFormationSource(userId, provenance);
  const plan = normalizeOntologyFormationPlan(userId, input.ontologyFormation.candidateId, input.ontologyFormation)!;
  const scoped = validateOntologyFormationScope(userId, undefined, plan, current.scopePolicy, current.provenance.sourceOrigin);
  if (scoped?.blockedReasons.length) throw new Error('KSTAR ontology source scope or plan is blocked');
  const policy = normalizeAbilityAssetScopePolicy(current.scopePolicy);
  if (policy) {
    const exceedsActionScope = plan.actions.some((action) => {
      if (action.intent !== 'create') return false;
      const rec = action.record as Record<string, unknown>;
      if (rec.access === 'owner_only') return false;
      if (rec.kind === 'module') {
        const scope = rec.scope as { kind?: string; id?: string } | undefined;
        if (policy.projectIds !== undefined && (scope?.kind !== 'project' || !scope.id || !policy.projectIds.includes(scope.id))) {
          return true;
        }
        if (policy.workspaceIds !== undefined && (scope?.kind !== 'workspace' || !scope.id || !policy.workspaceIds.includes(scope.id))) {
          return true;
        }
        if (policy.agentIds !== undefined && current.provenance.sourceOrigin) {
          const origin = current.provenance.sourceOrigin;
          if (scope?.kind === 'personal') return origin.workspaceId !== null || origin.projectId !== undefined;
          if (scope?.kind === 'workspace') return origin.workspaceId === null || scope.id !== origin.workspaceId;
          if (scope?.kind === 'project') return origin.projectId === undefined || scope.id !== origin.projectId;
          return true;
        }
      }
      return false;
    });
    if (exceedsActionScope) throw new Error('KSTAR ontology actions exceed source scope');
  }
}

/** Canonical encoding deliberately preserves missing fields (no default fillers). */
function canonical(value: unknown): string {
  const sort = (item: unknown): unknown => Array.isArray(item) ? item.map(sort)
    : item && typeof item === 'object' ? Object.fromEntries(Object.entries(item).filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => [k, sort(v)])) : item;
  return JSON.stringify(sort(value));
}
const digest = (value: unknown) => createHash('sha256').update(canonical(value)).digest('hex');

function reviewSourceRevisionInput(review: KstarReviewRecord, proof: KstarFormationProvenance): KstarReviewRecord {
  const approval = review.draftApproval;
  if (!proof.draftPendingReviewConfirmation || !approval || approval.confirmedAt !== review.confirmedAt
    || !isKstarReviewEvolutionReady(review)) return review;
  const { draftApproval: _approval, ...content } = review;
  // This is the exact workflow transition made by the draft approval owner.
  // Keep every live content and source field so edits still invalidate the proof.
  return {
    ...content,
    reviewStatus: 'pending', reviewState: 'inferred', confirmedAt: approval.originalConfirmedAt,
    inferenceMethod: approval.originalInferenceMethod, needsConfirmation: approval.originalNeedsConfirmation,
  };
}

export function kstarFormationCaptureKey(proof: KstarFormationProvenance): string {
  if (!proof.sourceRevision || !proof.cardFingerprint) throw new Error('KSTAR source revision is required');
  return `kstar-${digest({ cardId: proof.cardId, sourceRevision: proof.sourceRevision, fingerprint: proof.cardFingerprint, target: proof.target })}`;
}

/** Model transport/binding timestamps are not proposal content. Semantic arrays
 * retain order; a different action/body under the same identity is a conflict. */
export function kstarFormationPayloadDigest(input: SaveRecallCandidateInput): string {
  // Pure content binding only. The save owner verifies the original source
  // before constructing/storing this contract; a digest grants no authority.
  const sourceContract = input.kstarProvenance?.sourceOrigin !== undefined || input.kstarProvenance?.taskOwnedDraft === true
    ? normalizeAutomaticLearningSourceContract({ version: 1, originRequired: true,
      sourceOrigin: normalizeKstarFormationProvenance(input.kstarProvenance)?.sourceOrigin }) : undefined;
  return formationCandidatePayloadDigest(input, sourceContract);
}

/** One canonical semantic payload projection for the original candidate owner.
 * KSTAR wrapper passes no capture proof, preserving its exact historical hash.
 * A turn owner passes its fully verified proof and contract, never a fake card. */
export function formationCandidatePayloadDigest(input: SaveRecallCandidateInput,
  sourceContract?: AutomaticLearningSourceContractV1, captureProvenance?: RecallCaptureProvenance): string {
  return digest({ ...(sourceContract ? { sourceContract } : {}), ...(captureProvenance ? { captureProvenance } : {}),
    judgment: input.judgment, value: input.value, summary: input.summary, suggestedType: input.suggestedType,
    suggestedScope: input.suggestedScope, suggestedAction: input.suggestedAction, risk: input.risk,
    uncertainty: input.uncertainty, evidenceSummary: input.evidenceSummary, applicableWhen: input.applicableWhen,
    forbiddenWhen: input.forbiddenWhen, sourceRefs: normalizeCognitionSourceRefsForWrite(input.sourceRefs),
    evidenceRefs: normalizeCognitionSourceRefsForWrite(input.evidenceRefs || input.sourceRefs),
    scopePolicy: normalizeAbilityAssetScopePolicy(input.scopePolicy), spaceId: input.spaceId,
    learningSignal: input.learningSignal, learningProvenance: input.learningProvenance,
    ontology: input.ontologyFormation && { baselineRevision: input.ontologyFormation.baselineRevision,
      actions: input.ontologyFormation.actions, refs: input.ontologyFormation.refs, reason: input.ontologyFormation.reason,
      evidence: input.ontologyFormation.evidence, requiresTReview: input.ontologyFormation.requiresTReview,
      blockedReasons: input.ontologyFormation.blockedReasons } });
}

/** Owning order: transition -> grant -> sorted source records -> existing
 * deletion effects -> chats metadata queue -> sorted JSONL line locks ->
 * candidate-save lock. Never hold any of these across model work. */
export async function withKstarFormationSourceLocks<T>(userId: string, proof: KstarFormationProvenance, work: () => Promise<T>): Promise<T> {
  return withCognitionTransition(userId, () => withRecallAutoApprovalLock(userId, async () => {
    const requirement = await readKstarRequirement(userId, proof.requirementId);
    if (!requirement) throw new Error('KSTAR requirement unavailable');
    const episodes = await Promise.all(proof.episodeIds.map(id => readKstarEpisode(userId, id)));
    const files = [...new Set([
      kstarRecordPath(userId, 'evolution-cards', proof.cardId),
      kstarRecordPath(userId, 'requirements', proof.requirementId),
      kstarRecordPath(userId, 'tasks', requirement.taskId),
      ...proof.episodeIds.flatMap(id => [kstarRecordPath(userId, 'episodes', id), kstarRecordPath(userId, 'reviews', `ksr-${id}`)]),
      ...episodes.flatMap(row => row?.projectionId ? [recallJsonRecordPath(userId, 'projections', row.projectionId)] : []),
    ])].sort();
    const stableWork = async (): Promise<T> => {
      const current = await readKstarRequirement(userId, proof.requirementId);
      const currentEpisodes = await Promise.all(proof.episodeIds.map(id => readKstarEpisode(userId, id)));
      if (current?.taskId !== requirement.taskId || canonical(currentEpisodes.map(row => row?.projectionId)) !== canonical(episodes.map(row => row?.projectionId)))
        throw new Error('KSTAR source lock dependencies changed');
      // Record owners are now held, so the complete parent set cannot change
      // between dependency discovery and the final source read/local commit.
      const parents = new Set<string>([current!.conversationId]);
      for (const episode of currentEpisodes) {
        if (!episode?.projectionId) throw new Error('KSTAR projection unavailable');
        const review = await readKstarReview(userId, episode.id);
        const projection = await readContextProjection(userId, episode.projectionId, { preserveSourceBindings: true });
        for (const raw of [...episode.evidenceRefs, ...(review?.evidenceRefs || []), ...projection.sourceRefs]) {
          const refs = normalizeCognitionSourceRefsForWrite([raw]);
          if (refs.length !== 1) throw new Error('KSTAR malformed source evidence binding');
          const ref = refs[0];
          if (ref.locator) parents.add(ref.locator.conversationId);
          else if (ref.kind === 'conversation' && ref.subtype === 'session') parents.add(ref.id);
        }
      }
      return withConversationSourceConsistency(userId, [...parents].sort(), work);
    };
    const locked = async (index: number): Promise<T> => index === files.length ? stableWork()
      : fileEditLock(files[index]).runExclusive(() => locked(index + 1));
    return locked(0);
  }));
}

/** The episode builder stores local context slots and raw group message IDs.
 * Only the task owner can establish what they describe. Its revision already
 * binds the episode and controls, and its canonical references go to the draft.
 * Inspect the original fields before normalization strips unknown metadata. */
function isVerifiedEpisodeMarker(episode: KstarEpisodeRecord, raw: CognitionSourceRef,
  conversationId: string, verified: readonly CognitionSourceRef[]): boolean {
  if (!raw || typeof raw.id !== 'string' || (raw.excerpt !== undefined && typeof raw.excerpt !== 'string')
    || Object.keys(raw).some(key => !['kind', 'taxonomyVersion', 'subtype', 'id', 'excerpt'].includes(key))) return false;
  if (episode.sessionKind === 'cogseed_runtime' && raw.kind === 'context'
    && raw.taxonomyVersion === 1 && raw.subtype === 'context_file') {
    const slot = /^context-(0|[1-9]\d*)$/.exec(raw.id);
    return !!slot && episode.k.contextRefs[Number(slot[1])] === raw.id;
  }
  if (episode.sessionKind !== 'group_chat' || raw.kind !== 'conversation' || raw.subtype !== 'message'
    || raw.taxonomyVersion !== 2 || /^msg-[a-f0-9]{24}$/.test(raw.id)) return false;
  const id = cognitionMessageSourceId(conversationId, raw.id);
  return verified.some(ref => ref.kind === 'conversation' && ref.subtype === 'message' && ref.id === id
    && ref.locator?.conversationId === conversationId && ref.locator.messageId === raw.id);
}

/** Re-read durable identity, never the conversation's current/latest task.
 * source_brief preserves legacy source inspection, not permission to write.
 * new_write/publication independently require actual strict owning source;
 * review/grant/auto policy remains separate from source proof. */
async function currentFormationSource(userId: string, proof: KstarFormationProvenance,
  mode: 'source_brief' | 'new_write' | 'publication' | 'receipt_read' = 'source_brief') {
  const card = await readEvolutionCard(userId, proof.cardId);
  const requirement = await readKstarRequirement(userId, proof.requirementId);
  if (!card || !requirement || card.requirementId !== requirement.id || card.id !== evolutionCardId(requirement.id))
    throw new Error('KSTAR formation requirement/card unavailable');
  const task = await readKstarTask(userId, requirement.taskId);
  if (!task || !task.requirementIds.includes(requirement.id) || task.conversationId !== requirement.conversationId
    || card.taskId !== task.id || card.conversationId !== requirement.conversationId)
    throw new Error('KSTAR formation task membership mismatch');
  if (!proof.cardFingerprint || card.fingerprint !== proof.cardFingerprint) throw new Error('KSTAR card fingerprint changed');
  // Today the orchestrator records completion after model work. Task4 may
  // supply an explicitly started attempt through this same expected binding.
  if ((mode === 'new_write' || mode === 'source_brief') && proof.attempt !== card.attempts.length + 1) throw new Error('KSTAR effective attempt mismatch');
  if (!requirement.userMessageIds.length) throw new Error('KSTAR requirement user messages unavailable');
  const messages = [];
  const sourceRefs: CognitionSourceRef[] = [];
  const declaredRefs: CognitionSourceRef[] = [];
  for (const id of requirement.userMessageIds) {
    const owned = await readLocatedMessage(userId, { conversationId: requirement.conversationId, messageId: id });
    if (!owned || owned.message.from !== 'user')
      throw new Error('KSTAR requirement message unavailable');
    messages.push(owned);
    sourceRefs.push(cognitionMessageSourceRef(requirement.conversationId, { id, text: owned.message.text || '' }));
  }
  const conversation = messages[0].conversation;
  const workspaceId = requirement.workspaceId;
  const projectId = conversation.project_id || undefined;
  if (task.workspaceId !== workspaceId || conversation.space_id && conversation.space_id !== workspaceId)
    throw new Error('KSTAR source workspace mismatch');
  if (projectId && !safeId(projectId)) throw new Error('KSTAR source project invalid');
  // The original candidate ACL carries the complete intersection. Ontology
  // modules remain one anchor; their source-origin admission checks the other
  // dimension as well rather than discarding it during source formation.
  const originalScopePolicy = workspaceId || projectId ? {
    ...(workspaceId ? { workspaceIds: [workspaceId] } : {}),
    ...(projectId ? { projectIds: [projectId] } : {}),
  } : undefined;
  let sourceOrigin: TaskLearningSourceOriginV1 | undefined;
  const taskOwnedSources: Array<{ episodeId: string; revision: string }> = [];
  const episodes = [], reviews = [], projections = [];
  const foundReviews = new Set<string>();
  for (const id of [...proof.episodeIds].sort()) {
    const episode = await readKstarEpisode(userId, id);
    if (!episode || !card.evidence.episodeIds.includes(id) || !requirement.episodeIds.includes(id)
      || episode.requirementId !== requirement.id || episode.taskId !== task.id || !episode.projectionId
      || !requirement.projectionIds.includes(episode.projectionId)
      || episode.s.workspaceId !== workspaceId)
      throw new Error('KSTAR episode requirement/task/projection mismatch');
    const projection = await readContextProjection(userId, episode.projectionId, { preserveSourceBindings: true });
    if (projection.taskRunId !== task.id || projection.conversationId !== requirement.conversationId
      || projection.status !== 'confirmed' || projection.workspaceId !== workspaceId || projection.projectId !== projectId)
      throw new Error('KSTAR projection membership or scope mismatch');
    const review = await readKstarReview(userId, id);
    if (!review || review.episodeId !== id || !proof.reviewIds.includes(review.id) || !card.reviewIds.includes(review.id)
      || (!isKstarReviewEvolutionReady(review)
        && !(proof.draftPendingReviewConfirmation === true && isKstarReviewDraftEligible(review))
        && !(proof.approvalMode === 'auto' && isKstarReviewDraftEligible(review))
        && !(proof.taskOwnedDraft === true && isKstarReviewDraftEligible(review))))
      throw new Error('KSTAR review is not currently accepted and usable');
    foundReviews.add(review.id);
    episodes.push(episode); reviews.push(review); projections.push(projection);
    sourceRefs.push({ kind: 'execution_evaluation', subtype: 'execution', taxonomyVersion: 2, id: episode.id });
    // Normalize each stored ref independently: no first-wins union may hide
    // a stale version, wrong locator, or malformed sibling in the same list.
    // Native and group episodes resolve the same owning proof during capture,
    // write and receipt lookup so those paths derive the same revision.
    const needsActualSource = mode === 'new_write' || mode === 'publication'
      || proof.taskOwnedDraft === true || proof.sourceOrigin !== undefined
      || episode.sessionKind === 'group_chat' || episode.sessionKind === 'cogseed_runtime';
    const ownedSource = needsActualSource
      ? await (await import('../kstar/task-owned-review')).readTaskOwnedSource(userId, episode, { requireSourceOrigin: true }) : undefined;
    if (ownedSource) {
      const actual = ownedSource.sourceOrigin;
      if (!actual || actual.taskId !== task.id || actual.requirementId !== requirement.id
        || actual.conversationId !== requirement.conversationId || actual.workspaceId !== (workspaceId || null)
        || actual.projectId !== projectId || actual.episodeIds.length !== 1 || actual.episodeIds[0] !== episode.id
        || sourceOrigin && canonical({ ...sourceOrigin, episodeIds: [] }) !== canonical({ ...actual, episodeIds: [] }))
        throw new Error('KSTAR task source origin or scope mismatch');
      // Every episode is independently verified. Different source scopes must
      // not collapse to the first episode's origin or a shared candidate.
      sourceOrigin = { ...actual, episodeIds: [...proof.episodeIds].sort() };
      taskOwnedSources.push({ episodeId: episode.id, revision: ownedSource.revision });
      await (await import('../kstar/task-owned-review')).assertTaskOwnedWriteCurrent();
      await (await import('./task-learning-boundary')).assertSecondaryLearningAllowed(userId, ownedSource.guardInputs);
      (await import('../../model/core-agent/session-store')).captureSessionAccountGuard(userId)();
    }
    const storedRefs: CognitionSourceRef[] = [];
    const episodeRefs = ownedSource
      ? episode.evidenceRefs.filter(ref => !isVerifiedEpisodeMarker(episode, ref, requirement.conversationId, ownedSource.sourceRefs))
      : episode.evidenceRefs;
    // createInitialKstarReview copies the entire evidence array. Reuse the
    // verified episode view only for an exact copy, before normalization.
    const reviewRefs = ownedSource && isDeepStrictEqual(review.evidenceRefs, episode.evidenceRefs)
      ? episodeRefs : review.evidenceRefs;
    for (const raw of [...episodeRefs, ...reviewRefs, ...projection.sourceRefs]) {
      const normalized = normalizeCognitionSourceRefsForWrite([raw]);
      if (normalized.length !== 1) throw new Error('KSTAR malformed source evidence binding');
      // Attachment and context writers do not hold the formation source locks.
      // Apply the hold to every declared file before narrowing to the original
      // task's authoritative references. Committed reads bypass this path.
      if (normalized[0].kind === 'artifact_file') throw new Error('KSTAR file evidence lacks a participating mutation owner; draft held');
      storedRefs.push(normalized[0]);
    }
    sourceRefs.push(...(ownedSource?.sourceRefs ?? storedRefs));
    if (ownedSource) declaredRefs.push(...storedRefs);
  }
  if (proof.reviewIds.some(id => !foundReviews.has(id))) throw new Error('KSTAR review episode mismatch');
  const sources = [];
  const parents = new Map<string, { id: string; projectId?: string; workspaceId?: string; kind?: string }>();
  const bindings = new Map<string, string>();
  // An extra declaration can invalidate a draft but cannot grant the
  // candidate another source. Preserve existing revisions for exact matches.
  // Comparing full bindings keeps same-ID conflicts visible before deduplication.
  const authoritative = new Set(sourceRefs.map(canonical));
  const extraRefs = declaredRefs.filter(ref => !authoritative.has(canonical(ref)));
  for (const ref of [...sourceRefs, ...extraRefs]) {
    if (ref.kind === 'artifact_file') throw new Error('KSTAR file evidence lacks a participating mutation owner; draft held');
    // Message identities cannot substitute for an owning locator.
    // Do not enumerate other chats to invent the missing parent at admission.
    if (!ref.locator && ref.kind === 'conversation' && ref.subtype === 'message') throw new Error('KSTAR source evidence locator required');
    if (ref.degraded || !await isCognitionSourceEnabled(userId, ref)) throw new Error('KSTAR source unavailable');
    let version: unknown;
    if (ref.locator) {
      const read = await readLocatedSource(userId, ref);
      if (read.state !== 'available') throw new Error('KSTAR source evidence unavailable or changed');
      version = read.sourceVersion;
    } else if (ref.kind === 'execution_evaluation' && episodes.some(row => row.id === ref.id)) {
      const episode = episodes.find(row => row.id === ref.id)!;
      version = digest(episode);
      if (ref.sourceVersion && ref.sourceVersion !== episode.updatedAt && ref.sourceVersion !== version)
        throw new Error('KSTAR source evidence version changed');
    } else {
      version = (await readCognitionSourceBaselines(userId, [ref], { readOnlyConversations: true })).get(cognitionSourceRefKey(ref));
      if (!version) throw new Error('KSTAR source evidence unavailable');
      if (ref.sourceVersion && ref.sourceVersion !== JSON.parse(String(version)).sourceVersion)
        throw new Error('KSTAR source evidence version changed');
    }
    const parentId = ref.locator?.conversationId || (ref.kind === 'conversation' && ref.subtype === 'session' ? ref.id : undefined);
    if (parentId && !parents.has(parentId)) {
      const parent = await getConversation(userId, parentId);
      if (!parent || parent.deleted_at) throw new Error('KSTAR source parent unavailable');
      if ((parent.project_id || undefined) !== projectId || parent.space_id && parent.space_id !== workspaceId)
        throw new Error('KSTAR evidence parent scope mismatch');
      parents.set(parentId, { id: parentId, projectId: parent.project_id || undefined, workspaceId: parent.space_id, kind: parent.kind });
    }
    // Ranges can select different excerpts of one source. Parent/attachment
    // identity and resolved version must agree before any refs are merged.
    const binding = canonical({ version, locator: ref.locator && {
      conversationId: ref.locator.conversationId, messageId: ref.locator.messageId,
      attachmentName: ref.locator.attachmentName,
    } });
    const key = cognitionSourceRefKey(ref);
    if (bindings.has(key) && bindings.get(key) !== binding) throw new Error('KSTAR incompatible source evidence bindings');
    bindings.set(key, binding);
    sources.push({ ref, version, control: cognitionSourceControlSnapshot(userId, ref) });
  }
  const scopePolicy = sourceOrigin ? { ...originalScopePolicy, agentIds: [sourceOrigin.assistantId] } : originalScopePolicy;
  const refs = normalizeCognitionSourceRefsForWrite(sourceRefs);
  const settings = await readRecallCaptureSettings(userId);
  const draftMode = proof.draftPendingReviewConfirmation === true;
  const autoMode = proof.approvalMode === 'auto';
  const taskOwnedMode = proof.taskOwnedDraft === true;
  if ((mode === 'new_write' || mode === 'source_brief') && !draftMode && !autoMode && !taskOwnedMode && (!settings.kstarDraftsEnabled || !settings.kstarDraftGrantEpoch)) throw new Error('KSTAR explicit draft grant unavailable');
  const sourceRevision = digest({ requirement, task, episodes,
    reviews: reviews.map(review => reviewSourceRevisionInput(review, proof)), projections,
    ...(sourceOrigin ? { sourceOrigin, taskOwnedSources } : {}),
    conversation: { id: requirement.conversationId, projectId, workspaceId: conversation.space_id, kind: conversation.kind },
    messages: messages.map(row => row.message), parents: [...parents.values()].sort((a, b) => a.id.localeCompare(b.id)), sources });
  return { card, requirement, episode: episodes[0], review: reviews[0], workspaceId, projectId, scopePolicy, sourceRefs: refs,
    draftAuthorized: taskOwnedMode ? true : autoMode ? settings.enabled === true
      : draftMode ? settings.enabled === true
        : settings.kstarDraftsEnabled === true && !!settings.kstarDraftGrantEpoch,
    provenance: { ...proof, sourceRevision, ...(sourceOrigin ? { sourceOrigin } : {}),
      grantEpoch: taskOwnedMode ? kstarAutoGrantEpoch(userId + ':task-owned-draft-v1') : autoMode ? proof.grantEpoch || kstarAutoGrantEpoch(userId) : settings.kstarDraftGrantEpoch } };
}

/** Reuse the exact source/grant read under already-held source owners. This
 * verifies a Skill evolution's origin; it never grants permanent publication. */
export async function assertKstarSkillEvolutionSourceCurrent(userId: string, proof: KstarFormationProvenance): Promise<void> {
  const normalized = normalizeKstarFormationProvenance(proof);
  if (!normalized || normalized.target !== 'skill'
    || !normalized.sourceRevision
    || (!normalized.grantEpoch && normalized.approvalMode !== 'auto' && normalized.draftPendingReviewConfirmation !== true))
    throw new Error('KSTAR evolution source binding missing');
  const current = await currentFormationSource(userId, normalized, 'publication');
  const expectedEpoch = normalized.grantEpoch
    || (normalized.approvalMode === 'auto' ? kstarAutoGrantEpoch(userId) : undefined);
  if (!current.draftAuthorized || current.provenance.grantEpoch !== expectedEpoch)
    throw new Error('KSTAR draft grant changed or revoked');
  if (!current.provenance.sourceOrigin || canonical(current.provenance.sourceOrigin) !== canonical(normalized.sourceOrigin))
    throw new Error('KSTAR task source origin mismatch');
  if (current.provenance.sourceRevision !== normalized.sourceRevision) throw new Error('KSTAR source revision changed');
  if (['blocked', 'superseded'].includes(current.card.status)) throw new Error('KSTAR evolution source is paused or blocked');
}

/** Revalidate a Markdown proposal against the original KSTAR source. The
 * Markdown proposal owner validates its own content and target baseline. */
export async function assertKstarOntologyEvolutionSourceCurrent(
  userId: string,
  proof: KstarFormationProvenance,
  options: { acceptPendingReview?: boolean; newDraft?: boolean; automatic?: boolean; recoverCommitted?: boolean } = {},
) {
  const normalized = normalizeKstarFormationProvenance(proof);
  if (!normalized || normalized.target !== 'ontology' || !normalized.sourceRevision
    || (normalized.approvalMode === 'auto') !== (options.automatic === true)
    || (options.automatic === true && normalized.taskOwnedDraft)
    || (!normalized.draftPendingReviewConfirmation && !normalized.grantEpoch)) {
    throw new Error('KSTAR Markdown source binding missing');
  }
  // Automatic review confirmation changes the card fingerprint. A caller
  // that already verified the exact durable commit may reconcile it against
  // the current card while still requiring the original source revision.
  const card = options.automatic && options.recoverCommitted ? await readEvolutionCard(userId, normalized.cardId) : null;
  const current = await currentFormationSource(userId, card ? { ...normalized, cardFingerprint: card.fingerprint } : normalized,
    options.newDraft ? 'new_write' : 'publication');
  if (!current.draftAuthorized || current.provenance.grantEpoch !== normalized.grantEpoch)
    throw new Error('KSTAR draft grant changed or revoked');
  if (canonical(current.provenance.sourceOrigin ?? null) !== canonical(normalized.sourceOrigin ?? null))
    throw new Error('KSTAR task source origin mismatch');
  if (current.provenance.sourceRevision !== normalized.sourceRevision) throw new Error('KSTAR source revision changed');
  if (!options.acceptPendingReview && !isKstarReviewEvolutionReady(current.review))
    throw new Error('KSTAR review requires confirmation');
  if (['blocked', 'superseded'].includes(current.card.status)) throw new Error('KSTAR evolution source is paused or blocked');
  return current;
}

/** Capture before externally authorized model dispatch. Caller supplies the
 * expected attempt/fingerprint, but durable records determine every source. */
export async function captureKstarFormationSource(userId: string, input: {
  cardId: string; episodeId: string; reviewId: string; target: KstarFormationProvenance['target'];
  expectedAttempt: number; expectedFingerprint?: string;
}, options: { draftPendingReviewConfirmation?: true; approvalMode?: 'auto'; taskOwnedDraft?: true } = {}) {
  const card = await readEvolutionCard(userId, input.cardId);
  if (!card) throw new Error('KSTAR card unavailable');
  const proof = normalizeKstarFormationProvenance({ schemaVersion: 1, cardId: card.id, requirementId: card.requirementId,
    episodeIds: [input.episodeId], reviewIds: [input.reviewId], attempt: input.expectedAttempt, target: input.target,
    createdAt: new Date().toISOString(), cardFingerprint: input.expectedFingerprint,
    ...(options.draftPendingReviewConfirmation === true ? { draftPendingReviewConfirmation: true } : {}),
    ...(options.approvalMode === 'auto' ? { approvalMode: 'auto' } : {}),
    ...(options.taskOwnedDraft === true ? { taskOwnedDraft: true } : {}) })!;
  return withKstarFormationSourceLocks(userId, proof, () => currentFormationSource(userId, proof, 'source_brief'));
}

/** Read a receipt against the SAME current owning source snapshot as admission.
 * Attempt progression, edited candidate bodies and a revoked draft grant are
 * not source changes. Recompute the requested source's key independently of a
 * merged candidate's primary proof. No candidate/card/receipt is written here.
 * A digest-only legacy binding is sufficient only when this exact current
 * source can be reconstructed; it never licenses guessing historical content.
 */
export async function readKstarFormationReceipt(userId: string, input: {
  cardId: string; episodeId: string; reviewId: string; target: KstarFormationProvenance['target']; expectedCaptureKey?: string;
}): Promise<KstarFormationReceiptResult> {
  const settings = await readRecallCaptureSettings(userId);
  const draftAuthorized = settings.kstarDraftsEnabled === true && !!settings.kstarDraftGrantEpoch;
  const held = (reason: KstarFormationReceiptResult['reason']): KstarFormationReceiptResult => ({ status: 'held', reason, draftAuthorized });
  const card = await readEvolutionCard(userId, input.cardId);
  if (!card) return { status: 'pending', reason: 'evolution_card_pending', draftAuthorized };
  const proof = normalizeKstarFormationProvenance({ schemaVersion: 1, cardId: card.id, requirementId: card.requirementId,
    episodeIds: [input.episodeId], reviewIds: [input.reviewId], attempt: 1, target: input.target,
    createdAt: card.createdAt, cardFingerprint: card.fingerprint })!;
  try {
    return await withKstarFormationSourceLocks(userId, proof, async () => {
      const current = await currentFormationSource(userId, proof, 'receipt_read');
      const captureKey = kstarFormationCaptureKey(current.provenance);
      const base = { captureKey, sourceRevision: current.provenance.sourceRevision, draftAuthorized: current.draftAuthorized };
      if (input.expectedCaptureKey !== undefined && input.expectedCaptureKey !== captureKey) return { ...base, status: 'held', reason: 'source_revision_changed' };
      if (input.target === 'skill') return { ...base, status: 'pending', reason: 'skill_receipt_dependency' };
      const { findCaptureCandidateReceipt, candidateIdForCaptureKey } = await import('./candidate-service');
      const { readRecallJsonRecord } = await import('./store');
      const candidate = await findCaptureCandidateReceipt(userId, captureKey);
      if (!candidate) return { ...base, status: 'pending', reason: 'candidate_receipt_pending' };
      const receipt = await readRecallJsonRecord(userId, 'capture-candidate-receipts', candidateIdForCaptureKey(captureKey));
      const candidateBinding = candidate.captureReceiptBindings?.[captureKey];
      const binding = candidateBinding || receipt;
      if (!binding || binding.sourceRevision !== base.sourceRevision || !/^[a-f0-9]{64}$/.test(String(binding.payloadDigest || ''))
        || (candidate.contentPurgedAt && !receipt)
        || receipt && (receipt.captureKey !== captureKey || receipt.candidateId !== candidate.id
          || receipt.sourceRevision !== binding.sourceRevision || receipt.payloadDigest !== binding.payloadDigest))
        return { ...base, status: 'held', reason: 'candidate_receipt_binding_invalid' };
      const policy = normalizeAbilityAssetScopePolicy(candidate.scopePolicy);
      // Purge removes the candidate's scope and body. Its exact independent
      // receipt can confirm suppression after re-verifying the source above.
      if (candidate.ownerId !== userId || (!candidate.contentPurgedAt && (candidate.proposalTarget !== input.target
        || candidate.spaceId !== current.workspaceId || canonical(policy) !== canonical(normalizeAbilityAssetScopePolicy(current.scopePolicy)))))
        return { ...base, status: 'held', reason: 'candidate_scope_mismatch' };
      return { ...base, status: 'linked', reason: candidate.contentPurgedAt ? 'candidate_receipt_suppressed' : 'candidate_receipt_verified', candidateId: candidate.id, payloadDigest: String(binding.payloadDigest) };
    });
  } catch {
    return held('source_unavailable_or_changed');
  }
}

export interface KstarFormationReceiptResult {
  status: 'pending' | 'held' | 'linked';
  reason: 'evolution_card_pending' | 'candidate_receipt_pending' | 'candidate_receipt_verified' | 'candidate_receipt_suppressed' | 'skill_receipt_dependency'
    | 'source_revision_changed' | 'source_unavailable_or_changed' | 'candidate_receipt_binding_invalid' | 'candidate_scope_mismatch';
  draftAuthorized: boolean;
  captureKey?: string;
  sourceRevision?: string;
  candidateId?: string;
  payloadDigest?: string;
}
