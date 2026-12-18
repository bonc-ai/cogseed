import { prepareCandidateLearningGuard } from '../recall/task-learning-boundary';
/**
 * Candidate SKILL publication: cognition transition -> source/grant owners ->
 * promotion pool -> existing version mutation owner. The immutable version is
 * the commit point; decision/reference/candidate phases are recoverable and
 * never run in a callback that could roll back an already-confirmed candidate.
 */
import { createHash } from 'node:crypto';
import { captureSessionAccountGuard } from '../../model/core-agent/session-store';
import { safeId } from '../../storage';
import { withCognitionTransition } from '../cognition_bridge';
import { withConversationSourceConsistency } from '../chats';
import { assertSkillCandidatePublication, readRecallCandidate, recordSkillCandidatePublication, withRecallCandidatePromotionLock,
  type RecallCandidateRecord, type RecallAssetHandoffReceipt, type PromoteRecallCandidateOptions } from '../recall/candidate-service';
import { withKstarFormationSourceLocks } from '../recall/kstar-formation-provenance';
import { getCustomSkillForUser, setSkillCognitionMetaForUser, skillMdContent } from '../skills';
import { applySkillTreeVersion, prepareSkillTreeVersion, recoverSkillVersionMutations } from '../skills/version-mutation-service';
import { listSkillVersions, type SkillVersionRecord } from '../skills/version-store';
import { upsertSkillReference, type SkillReferenceOutcome } from './skill-home';
import { humanInstructionDigest } from './human-instruction-provenance';
import { listReviewDecisions, writeReviewDecision, type ReviewDecision } from './review-decision';

export interface SkillFormationResult {
  skillId: string;
  created: boolean;
  reference: SkillReferenceOutcome;
  version: string;
  revisionId: string;
  candidate: RecallCandidateRecord;
  publishedCandidate: RecallCandidateRecord;
  decision: ReviewDecision;
  receipt: RecallAssetHandoffReceipt;
}
interface FormationCommit {
  kind: 'skill_formation';
  schemaVersion: 1;
  userId: string;
  skillId: string;
  candidate: RecallCandidateRecord;
  content: string;
  bodyHash: string;
  formationId: string;
}
const bodyDigest = (content: string) => createHash('sha256').update(content).digest('hex');
function formationIdentity(commit: Omit<FormationCommit, 'formationId'>): string {
  return humanInstructionDigest(commit);
}
function readFormationCommit(userId: string, candidateId: string, decision: ReviewDecision): FormationCommit {
  const commit = JSON.parse(decision.modified_content || 'null') as FormationCommit;
  if (!commit || commit.kind !== 'skill_formation' || commit.schemaVersion !== 1 || commit.userId !== userId
    || !safeId(commit.skillId) || commit.candidate?.id !== candidateId || commit.candidate.ownerId !== userId
    || typeof commit.content !== 'string' || bodyDigest(commit.content) !== commit.bodyHash
    || !(decision.actor === 'user' || decision.actor === 'system' && commit.candidate.kstarProvenance?.approvalMode === 'auto')
    || decision.decision_type !== 'accept' || decision.antecedent_ref !== candidateId
    || decision.scope !== commit.candidate.suggestedScope) throw new Error('invalid skill formation decision');
  const { formationId, ...identity } = commit;
  if (formationId !== formationIdentity(identity)) throw new Error('skill formation identity conflict');
  return commit;
}
function matchingVersion(records: SkillVersionRecord[], commit: FormationCommit, decision: ReviewDecision): SkillVersionRecord | undefined {
  return records.find(record => record.source.kind === 'skill_evolution' && record.source.proposalId === commit.candidate.id
    && record.source.runId === decision.decision_id && record.source.draftHash === commit.formationId
    && record.files?.some(file => file.path === 'SKILL.md' && file.contentHash === commit.bodyHash));
}
async function finishCommitted(userId: string, commit: FormationCommit, decision: ReviewDecision, record: SkillVersionRecord,
  created: boolean): Promise<SkillFormationResult> {
  if (!matchingVersion([record], commit, decision)) throw new Error('skill formation committed body identity mismatch');
  const current = await readRecallCandidate(userId, commit.candidate.id);
  if (['rejected', 'ignored', 'expired', 'integrated', 'deferred'].includes(current.status)) throw new Error('skill candidate is terminal or paused');
  if (current.promotedAssetId && current.promotedAssetId !== commit.skillId
    || current.status === 'confirmed' && current.reviewDecisionId !== decision.decision_id) throw new Error('skill candidate committed target conflict');
  if (!await getCustomSkillForUser(userId, commit.skillId)) throw new Error('committed skill tree unavailable; recovery cannot rewrite it');
  if (!setSkillCognitionMetaForUser(userId, commit.skillId, { cognitionOwned: true, cognitionSource: 'formed' }))
    throw new Error('skill cognition marker write failed');
  const affiliationSelection: string | null | undefined = current.affiliationSpaceId === undefined
    ? current.affiliationSuggestion?.suggested === 'space' && typeof current.spaceId === 'string' && current.spaceId
      ? current.spaceId : undefined
    : current.affiliationSpaceId === null ? null
      : typeof current.affiliationSpaceId === 'string' && current.affiliationSpaceId
        ? current.affiliationSpaceId : undefined;
  const reference = await upsertSkillReference(userId, { skillId: commit.skillId,
    ...(affiliationSelection !== undefined ? { affiliationSpaceId: affiliationSelection } : {}) });
  if (reference === 'conflict') throw new Error('skill reference conflict');
  const saved = await recordSkillCandidatePublication(userId, commit.candidate, commit.skillId, record.version, decision);
  return { skillId: commit.skillId, created, reference, version: record.version, revisionId: record.revisionId, publishedCandidate: commit.candidate, ...saved };
}
async function recoverPublication(userId: string, candidateId: string): Promise<SkillFormationResult | undefined> {
  // The journal and immutable receipt are resolved before deriving any body or
  // target from a now-edited candidate. A historical edit is never overwritten.
  const decisions = (await listReviewDecisions(userId, `recall_candidate:${candidateId}`))
    .filter(row => row.decision === 'confirm_skill_formation');
  for (const decision of decisions) {
    const commit = readFormationCommit(userId, candidateId, decision);
    await recoverSkillVersionMutations(userId, commit.skillId);
    const record = matchingVersion(await listSkillVersions(userId, commit.skillId), commit, decision);
    if (record) return finishCommitted(userId, commit, decision, record, false);
    if (decision.asset_id || decision.outcome === 'asset_created') throw new Error('committed skill version unavailable; recovery cannot grant a new write');
  }
  return undefined;
}

/** Resume metadata only; absence of a durable version never authorizes a write. */
export function recoverSkillFromCandidate(userId: string, candidateId: string): Promise<SkillFormationResult | undefined> {
  return withCognitionTransition(userId, () => withRecallCandidatePromotionLock(userId, () => recoverPublication(userId, candidateId)));
}

export function skillIdForCandidate(candidate: Pick<RecallCandidateRecord, 'id' | 'summary'>): string {
  const tail = String(candidate.id || '').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 60);
  return `skill-${tail || 'candidate'}`;
}

function clip(value: unknown, max: number): string {
  return String(value ?? '').replace(/\r\n/g, '\n').trim().slice(0, max);
}

function skillBody(candidate: RecallCandidateRecord): string {
  const title = clip(candidate.summary || candidate.judgment, 120);
  const parts = [
    `# ${title}`,
    clip(candidate.judgment, 8_000),
    ...(candidate.value ? [`价值：${clip(candidate.value, 2_000)}`] : []),
    ...(candidate.applicableWhen?.length ? [`适用：${candidate.applicableWhen.map((item) => clip(item, 300)).join('；')}`] : []),
    ...(candidate.forbiddenWhen?.length ? [`不适用：${candidate.forbiddenWhen.map((item) => clip(item, 300)).join('；')}`] : []),
  ].filter(Boolean);
  return parts.join('\n\n').slice(0, 16_000);
}


/** Stage an existing automatic method in the original complete-package review
 * pool. Call only AFTER candidate/source owners return: the package service
 * acquires its own source locks. This is neither approval nor publication. */
export async function stageSkillCandidatePackage(userId: string, candidateId: string) {
  const account = captureSessionAccountGuard(userId);
  const candidate = await readRecallCandidate(userId, candidateId);
  const provenance = candidate.kstarProvenance;
  if (candidate.ownerId !== userId || candidate.proposalTarget !== 'skill'
    || !['pending_review', 'observed', 'weak_observation'].includes(candidate.status)
    || candidate.contentPurgedAt || !provenance?.sourceOrigin || provenance.target !== 'skill'
    || candidate.captureProvenance || candidate.humanInstructionProvenance)
    throw new Error('skill package requires the original pending KSTAR candidate');
  const [{ buildSkillPackageFiles }, service, versions, reviews, episodes] = await Promise.all([
    import('../skills/package-builder'), import('../skill_evolution/service'), import('../skills/version-store'),
    import('../kstar/review-service'), import('../kstar/episode-store'),
  ]);
  // Freeze the actual saved candidate, not a new caller approval. The service
  // compares this snapshot to its current owner on preparation and after scan.
  const snapshot = versions.normalizeSkillCandidateSourceSnapshot({ candidateId: candidate.id,
    candidateSnapshotHash: humanInstructionDigest(candidate), captureReceiptBindings: candidate.captureReceiptBindings,
    scopePolicy: candidate.scopePolicy, ...(candidate.spaceId ? { spaceId: candidate.spaceId } : {}) });
  if (!snapshot) throw new Error('skill package original candidate binding unavailable');
  const evalCases = [];
  for (const episodeId of provenance.episodeIds) {
    const episode = await episodes.readKstarEpisode(userId, episodeId);
    const review = await reviews.readKstarReview(userId, episodeId);
    if (!episode || !review || !provenance.reviewIds.includes(review.id) || review.episodeId !== episode.id
      || !review.expectedResult?.trim() || !review.lesson?.trim())
      throw new Error('skill package original review case unavailable');
    evalCases.push({ id: review.id, kind: 'prompt' as const,
      input: JSON.stringify({ task: episode.t.normalizedTask || episode.t.userGoal,
        expectedResult: review.expectedResult, observedResult: review.actualResult }),
      expected: review.lesson });
  }
  const skillId = skillIdForCandidate(candidate);
  const files = buildSkillPackageFiles({ skillId, title: clip(candidate.summary || candidate.judgment, 120),
    description: clip(candidate.value || candidate.judgment, 500).replace(/\s+/g, ' '), body: skillBody(candidate), evalCases });
  account();
  // Original deterministic payload/preparation identities replay the same
  // proposal; no side ledger, generated script or successful eval is invented.
  const result = await service.proposeSkillCreation(userId, { skillId,
    title: clip(candidate.summary || candidate.judgment, 120), rationale: candidate.judgment,
    evidenceRefs: [...provenance.episodeIds, ...provenance.reviewIds], files,
    source: { kind: 'kstar', provenance, ...snapshot } });
  account();
  return { skillId, ...result };
}

export async function writeSkillFromCandidate(
  userId: string, candidate: RecallCandidateRecord,
  options: PromoteRecallCandidateOptions & { skillId?: string } = {},
): Promise<SkillFormationResult> {
  const autoEvolution = options.actor === 'system'
    && candidate.kstarProvenance?.approvalMode === 'auto';
  if (options.actor !== 'user' && !autoEvolution)
    throw new Error('SKILL publication requires exact user confirmation');
  // Historical publication recovery is metadata-only. Its exact decision and
  // immutable version survive source removal/revocation; no fresh learning
  // grant is needed unless this invocation will create a new version.
  const recovered = await recoverSkillFromCandidate(userId, candidate.id);
  if (recovered) return recovered;
  const learningGuard=await prepareCandidateLearningGuard(userId,candidate);
  // The established owner order: cognition -> grant/source -> candidate
  // promotion. It now wraps only short reads and the final commit; the authored
  // scan/model work happens with every one of these owners released.
  const withOwners = <T>(work: () => Promise<T>): Promise<T> => withCognitionTransition(userId, () =>
    candidate.kstarProvenance ? withKstarFormationSourceLocks(userId, candidate.kstarProvenance, work)
      : candidate.humanInstructionProvenance ? withConversationSourceConsistency(userId, [candidate.humanInstructionProvenance.cid], work)
        : work());
  type FormationBaseline = { kind: 'recovered'; recovered: SkillFormationResult }
    | { kind: 'publish'; current: RecallCandidateRecord; skillId: string; content: string;
      commit: FormationCommit; decision: ReviewDecision };
  const baseline = await withOwners((): Promise<FormationBaseline> => withRecallCandidatePromotionLock(userId, async () => {
    const recovered = await recoverPublication(userId, candidate.id);
    if (recovered) return { kind: 'recovered', recovered };
    const current = await readRecallCandidate(userId, candidate.id);
    await assertSkillCandidatePublication(userId, current, options);
    if (humanInstructionDigest(candidate) !== humanInstructionDigest(current)) throw new Error('skill candidate changed; confirm current content again');
    const skillId = options.skillId || skillIdForCandidate(current);
    if (!safeId(skillId)) throw new Error('invalid skill id');
    const content = skillMdContent(skillId, clip(current.summary || current.judgment, 500), skillBody(current));
    const identity = { kind: 'skill_formation' as const, schemaVersion: 1 as const, userId, skillId, candidate: current, content, bodyHash: bodyDigest(content) };
    const commit: FormationCommit = { ...identity, formationId: formationIdentity(identity) };
    const decisionId = `rd_${commit.formationId.slice(0, 24)}`;
    const prior = (await listReviewDecisions(userId, `recall_candidate:${current.id}`)).find(row => row.decision_id === decisionId);
    const decision = prior || await writeReviewDecision(userId, { targetRef: `recall_candidate:${current.id}`, decisionId,
      decisionType: 'accept', decision: 'confirm_skill_formation', actor: options.actor, antecedentRef: current.id,
      scope: current.suggestedScope, modifiedContent: JSON.stringify(commit), idempotencyKey: commit.formationId });
    if (prior && readFormationCommit(userId, current.id, prior).formationId !== commit.formationId) throw new Error('skill formation conflict');
    return { kind: 'publish', current, skillId, content, commit, decision };
  }));
  if (baseline.kind === 'recovered') return baseline.recovered;
  const frozen = baseline;
  // Authored preparation with no owner held: the real scan, the original
  // skeleton completion and the post-skeleton re-validation all run here.
  const prepared = await prepareSkillTreeVersion({ userId, skillId: frozen.skillId,
    files: [{ path: 'SKILL.md', content: frozen.content }] });
  try {
    // A concurrent writer may have committed while this scanner waited. Read
    // that actual receipt before re-entering source owners that can disappear.
    const replay = await recoverSkillFromCandidate(userId, candidate.id);
    if (replay) return replay;
    return await withOwners(() => withRecallCandidatePromotionLock(userId, async () => {
      const replay = await recoverPublication(userId, candidate.id);
      if (replay) return replay;
      const latest = await readRecallCandidate(userId, candidate.id);
      await assertSkillCandidatePublication(userId, latest, options);
      if (humanInstructionDigest(latest) !== humanInstructionDigest(frozen.current))
        throw new Error('skill candidate changed during scan');
      const beforeMutation = async () => {
        await learningGuard.assertCurrent();
        const fresh = await readRecallCandidate(userId, candidate.id);
        await assertSkillCandidatePublication(userId, fresh, options);
        if (humanInstructionDigest(fresh) !== humanInstructionDigest(frozen.current)) throw new Error('skill candidate changed during scan');
      };
      const applied = await applySkillTreeVersion({ userId, skillId: frozen.skillId,
        files: [{ path: 'SKILL.md', content: frozen.content }], operation: 'evolution',
        source: { kind: 'skill_evolution', proposalId: frozen.current.id, runId: frozen.decision.decision_id, draftHash: frozen.commit.formationId },
        requireAbsent: true, preserveCommittedVersion: true, beforeMutation, prepared });
      return finishCommitted(userId, frozen.commit, frozen.decision, applied.record, true);
    }));
  } finally {
    await prepared.dispose();
  }
}
