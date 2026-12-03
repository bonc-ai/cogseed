/**
 * Candidate SKILL publication: cognition transition -> source/grant owners ->
 * promotion pool -> existing version mutation owner. The immutable version is
 * the commit point; decision/reference/candidate phases are recoverable and
 * never run in a callback that could roll back an already-confirmed candidate.
 */
import { createHash } from 'node:crypto';
import { safeId } from '../../storage';
import { withCognitionTransition } from '../cognition_bridge';
import { withConversationSourceConsistency } from '../chats';
import { assertSkillCandidatePublication, readRecallCandidate, recordSkillCandidatePublication, withRecallCandidatePromotionLock,
  type RecallCandidateRecord, type RecallAssetHandoffReceipt, type PromoteRecallCandidateOptions } from '../recall/candidate-service';
import { withKstarFormationSourceLocks } from '../recall/kstar-formation-provenance';
import { getCustomSkillForUser, setSkillCognitionMetaForUser, skillMdContent } from '../skills';
import { applySkillTreeVersion, recoverSkillVersionMutations } from '../skills/version-mutation-service';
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
    || decision.actor !== 'user' || decision.decision_type !== 'accept' || decision.antecedent_ref !== candidateId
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
  const reference = await upsertSkillReference(userId, { skillId: commit.skillId });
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

export async function writeSkillFromCandidate(
  userId: string, candidate: RecallCandidateRecord,
  options: PromoteRecallCandidateOptions & { skillId?: string } = {},
): Promise<SkillFormationResult> {
  const autoEvolution = options.actor === 'system'
    && candidate.kstarProvenance?.approvalMode === 'auto';
  if (options.actor !== 'user' && !autoEvolution)
    throw new Error('SKILL publication requires exact user confirmation');
  return withCognitionTransition(userId, async () => {
    const recovered = await withRecallCandidatePromotionLock(userId, () => recoverPublication(userId, candidate.id));
    if (recovered) return recovered;
    const current = await readRecallCandidate(userId, candidate.id);
    const publish = () => withRecallCandidatePromotionLock(userId, async () => {
      const replay = await recoverPublication(userId, candidate.id);
      if (replay) return replay;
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
      const beforeMutation = async () => {
        const latest = await readRecallCandidate(userId, current.id);
        await assertSkillCandidatePublication(userId, latest, options);
        if (humanInstructionDigest(latest) !== humanInstructionDigest(current)) throw new Error('skill candidate changed during scan');
      };
      const applied = await applySkillTreeVersion({ userId, skillId, files: [{ path: 'SKILL.md', content }], operation: 'evolution',
        source: { kind: 'skill_evolution', proposalId: current.id, runId: decision.decision_id, draftHash: commit.formationId },
        requireAbsent: true, preserveCommittedVersion: true, beforeMutation });
      return finishCommitted(userId, commit, decision, applied.record, true);
    });
    // Keep the established grant/source owner order; final callbacks only read
    // their already-held sources and never acquire an outer owner in reverse.
    if (current.kstarProvenance) return withKstarFormationSourceLocks(userId, current.kstarProvenance, publish);
    if (current.humanInstructionProvenance) return withConversationSourceConsistency(userId, [current.humanInstructionProvenance.cid], publish);
    return publish();
  });
}
