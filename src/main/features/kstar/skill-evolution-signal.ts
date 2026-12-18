/**
 * 复盘信号 → SKILL 进化提案（KSTAR 演进链路的一环，判断 5/8）。
 *
 * 只有「差于预期」的复盘才产补丁提案；目标限本任务真实调用过的自建技能
 * （E1 按归属判定）；提案先过 skill_evolution 三道门，KSTAR 再以版本化事务
 * 晋升 live（保留 pre-image，观察期退化可回滚）。模型起草属异步后台加工，
 * 失败只记日志，绝不改变已返回的任务收尾结论。
 */
import { createLogger } from '../../logger';
import { safeId } from '../../storage';
import { createHash } from 'node:crypto';
import { fileEditLock } from '../../util/locks';
import { kstarRecordPath } from './paths';
import { backgroundModelHeldReason } from './review-inference';
import { queryKstarEpisodeSkillSignals } from './knowledge-audit';
import { readKstarRequirement } from './requirement-store';
import { isSelfBuiltSkillForUser } from '../skills';
import { prepareSkillEvolution, proposeSkillEvolution, readSkillEvolutionProposal, findPreparedSkillEvolutionProposal, type SkillEvolutionPatch } from '../skill_evolution/service';
import { captureKstarFormationSource } from '../recall/kstar-formation-provenance';
import { evolutionCardId, readEvolutionCard, type KstarEvolutionCardRecord } from './evolution-card';
import { readKstarEpisode, readKstarJsonRecord, replaceKstarJsonRecord } from './episode-store';
import { isKstarReviewDraftEligible, isKstarReviewEvolutionReady, readKstarReview } from './review-service';
import type { KstarRequirementRecord } from './requirement-types';

const log = createLogger('kstar.skill-evolution-signal');

const MAX_SKILL_BODY_CHARS = 16_000;
const MAX_PATCH_TEXT_CHARS = 8_000;

export interface SkillEvolutionSignalResult {
  staged: Array<{ skillId: string; proposalId: string }>;
  rejected: Array<{ skillId: string; reasons: string[] }>;
  skipped: string[];
}

export interface SkillEvolutionSignalOptions {
  signal?: AbortSignal;
  runModel?: (input: { systemPrompt: string; message: string }) => Promise<string>;
  propose?: typeof proposeSkillEvolution;
  /** Optional narrowing only; injected IDs never confer source membership. */
  invokedSkillIds?: string[];
  modelCandidates?: readonly { provider: string; model: string }[];
  /** Actual stored source selected by the card owner; IDs only narrow the stored pairs. */
  selectedSource?: { episodeId: string; reviewId: string };
  /** Recovery can read existing proposals, never prepare, dispatch or stage. */
  receiptsOnly?: boolean;
  /** Task-time evolution commits immediately; nightly drafts stay manual. */
  approvalMode?: 'auto' | 'manual';
  /** Pending review staged for human confirmation before review acceptance. */
  draftPendingReviewConfirmation?: boolean;
  /** 只读效果证据（资产版本使用与结果计数），只作模型输入。 */
  effectEvidence?: string;
}

export function skillEvolutionInputId(card: KstarEvolutionCardRecord, skillId: string): string {
  return 'ksi-' + createHash('sha256').update(JSON.stringify({ cardId: card.id, fingerprint: card.fingerprint, skillId })).digest('hex').slice(0, 32);
}

function patchDraftSystemPrompt(): string {
  return [
    'You draft a bounded maintenance patch for a self-built skill package, based on task retrospective lessons.',
    'Return ONLY strict JSON: {"file":"SKILL.md or references/<name>.md","find":"<exact existing text>","replace":"<replacement text>","rationale":"<one line>"}',
    'Rules: "find" must be copied verbatim from the provided skill body; change at most one contiguous passage; keep the patch small (well under 200 changed lines); never invent credentials, paths or commands.',
    'If the lesson does not imply a concrete text change, return {"skip":true}.',
  ].join('\n');
}

function parsePatchDraft(raw: string): { patch: SkillEvolutionPatch; rationale?: string } | 'skip' | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw.trim().replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, ''));
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const record = parsed as Record<string, unknown>;
  if (record.skip === true) return 'skip';
  const file = typeof record.file === 'string' ? record.file : '';
  if (file !== 'SKILL.md' && !/^references\/[A-Za-z0-9_-]+\.md$/.test(file)) return null;
  const find = typeof record.find === 'string' ? record.find : '';
  const replace = typeof record.replace === 'string' ? record.replace : '';
  if (!find.trim() || find.length > MAX_PATCH_TEXT_CHARS || replace.length > MAX_PATCH_TEXT_CHARS) return null;
  return {
    patch: { file, find, replace },
    ...(typeof record.rationale === 'string' && record.rationale.trim()
      ? { rationale: record.rationale.trim().slice(0, 500) }
      : {}),
  };
}

/** Reuse C1 exact positive subset, bounded by persisted requirement/episode ownership.
 * No cid/time-only joins, complete aggregate claims or inferred absence. */
export async function invokedSelfBuiltSkills(userId: string, requirementId: string, selectedEpisodeId?: string): Promise<string[]> {
  const requirement = await readKstarRequirement(userId, requirementId);
  if (!requirement || requirement.ownerId !== userId) return [];
  const ids = new Set<string>();
  for (const episodeId of requirement.episodeIds) {
    if (selectedEpisodeId && selectedEpisodeId !== episodeId) continue;
    const episode = await readKstarEpisode(userId, episodeId);
    if (!episode || episode.requirementId !== requirement.id || episode.taskId !== requirement.taskId) continue;
    const signals = await queryKstarEpisodeSkillSignals(userId, episodeId, requirement.conversationId);
    for (const signal of signals) {
      const id = signal.delta?.skill_id;
      if (typeof id === 'string' && safeId(id) && isSelfBuiltSkillForUser(userId, id)) ids.add(id);
    }
  }
  return [...ids].sort();
}

export async function proposeSkillEvolutionFromRetrospective(
  userId: string,
  requirement: KstarRequirementRecord,
  options: SkillEvolutionSignalOptions = {},
): Promise<SkillEvolutionSignalResult> {
  const result: SkillEvolutionSignalResult = { staged: [], rejected: [], skipped: [] };
  if (!safeId(userId) || !safeId(requirement.id) || requirement.ownerId !== userId) {
    result.skipped.push('invalid_reference');
    return result;
  }
  const current = await readKstarRequirement(userId, requirement.id);
  if (!current) { result.skipped.push('requirement_unavailable'); return result; }
  requirement = current;
  const episodes = (
    await Promise.all(requirement.episodeIds.map((episodeId) => readKstarEpisode(userId, episodeId)))
  ).filter((episode): episode is NonNullable<typeof episode> => Boolean(episode) && episode!.requirementId === requirement.id && episode!.taskId === requirement.taskId);
  const reviews = (
    await Promise.all(episodes.map((episode) => readKstarReview(userId, episode.id)))
  ).filter((review): review is NonNullable<typeof review> => Boolean(review));
  const card = await readEvolutionCard(userId, evolutionCardId(requirement.id));
  if (!card) { result.skipped.push('source_card_unavailable'); return result; }
  const lessons = reviews.filter(review => review.outcome === 'worse_than_expected' && String(review.reason || '').trim()
    && review.reviewStatus !== 'rejected' && review.reviewState !== 'unknown'
    && !(review.needsConfirmation && review.reviewState !== 'confirmed')
    && card.reviewIds.includes(review.id) && card.evidence.episodeIds.includes(review.episodeId))
    .sort((a, b) => b.confidence - a.confidence);
  const selected = options.selectedSource
    ? lessons.find(review => review.id === options.selectedSource!.reviewId && review.episodeId === options.selectedSource!.episodeId)
    : lessons[0];
  if (!selected) {
    result.skipped.push('no_learning_signal');
    return result;
  }

  const owned = await invokedSelfBuiltSkills(userId, requirement.id, selected.episodeId);
  const selfBuilt = options.invokedSkillIds ? owned.filter(id => options.invokedSkillIds!.includes(id)) : owned;
  if (!selfBuilt.length) { result.skipped.push('no_self_built_skill_invoked'); return result; }

  const runModel = options.runModel;
  const propose = options.propose ?? proposeSkillEvolution;
  const lessonText = [selected]
    .map((review) => `- ${String(review.reason).trim().slice(0, 600)}`)
    .join('\n')
    .slice(0, 2_000);

  for (const skillId of selfBuilt) {
    if (options.signal?.aborted) { result.skipped.push('cancelled'); break; }
    const id = skillEvolutionInputId(card, skillId);
    await fileEditLock(kstarRecordPath(userId, 'evolution-skill-inputs', id) + '.work').runExclusive(async () => {
      let receipt = await readKstarJsonRecord(userId, 'evolution-skill-inputs', id);
      const save = async (fields: Record<string, unknown>) => {
        receipt = await replaceKstarJsonRecord(userId, 'evolution-skill-inputs', { schemaVersion: 1, ownerId: userId, id,
          ...receipt, skillId, fingerprint: card.fingerprint, ...fields });
      };
      try {
        // A durable proposal identity is resolved before any provider or quota-bearing work.
        if (typeof receipt?.proposalId === 'string') {
          const actual = readSkillEvolutionProposal(userId, skillId, receipt.proposalId);
          if (!actual || actual.ownerId !== userId || actual.preparedId !== receipt.preparedId) throw new Error('proposal_receipt_unavailable');
          if (actual.status === 'rejected') result.rejected.push({ skillId, reasons: ['proposal_rejected'] });
          else result.staged.push({ skillId, proposalId: actual.id });
          return;
        }
        // The final work attempt can commit while losing its response. Look up
        // its exact saved identity before the cap; this read cannot create work.
        if (typeof receipt?.preparedId === 'string' && receipt.draft && typeof receipt.draft === 'object' && !Array.isArray(receipt.draft)) {
          const draft = receipt.draft as Parameters<typeof proposeSkillEvolution>[1];
          if (draft.skillId !== skillId || draft.preparedId !== receipt.preparedId) throw new Error('proposal_receipt_payload_mismatch');
          const actual = await findPreparedSkillEvolutionProposal(userId, { ...draft, preparedId: receipt.preparedId });
          if (actual) {
            await save({ state: actual.status === 'rejected' ? 'rejected' : 'staged', proposalId: actual.id });
            if (actual.status === 'rejected') result.rejected.push({ skillId, reasons: ['proposal_rejected'] });
            else result.staged.push({ skillId, proposalId: actual.id });
            return;
          }
        }
        if (receipt?.state === 'declined') { result.skipped.push(`model_declined:${skillId}`); return; }
        if (options.receiptsOnly) { result.skipped.push(`target_receipt_unavailable:${skillId}`); return; }
        const attempts = typeof receipt?.attempts === 'number' ? receipt.attempts : 0;
        if (attempts >= 3) { result.skipped.push(`retry_exhausted:${skillId}`); return; }
        const held = await backgroundModelHeldReason(userId, runModel);
        if (!receipt?.draft && held) { result.skipped.push(held); return; }
        await save({ state: 'started', attempts: attempts + 1 });
        if (!receipt?.draft) {
          const review = selected;
          const draftPending = options.draftPendingReviewConfirmation === true
            || (!isKstarReviewEvolutionReady(review) && isKstarReviewDraftEligible(review));
          const captured = await captureKstarFormationSource(userId, { cardId: card.id, episodeId: review.episodeId,
            reviewId: review.id, target: 'skill', expectedAttempt: card.attempts.length + 1, expectedFingerprint: card.fingerprint },
          {
            ...(options.approvalMode === 'auto' ? { approvalMode: 'auto' as const } : {}),
            ...(draftPending ? { draftPendingReviewConfirmation: true as const } : {}),
          });
          const prepared = await prepareSkillEvolution(userId, skillId, { kind: 'kstar', provenance: captured.provenance });
          await save({ preparedId: prepared.id, sourceRevision: captured.provenance.sourceRevision });
          const body = prepared.baseline.files.find(file => file.path === 'SKILL.md')!.content;
          if (body.length > MAX_SKILL_BODY_CHARS) throw new Error('skill_body_too_large');
          if (options.signal?.aborted) throw new DOMException('cancelled', 'AbortError');
          const modelInput = { systemPrompt: patchDraftSystemPrompt(),
            message: JSON.stringify({ taskGoal: requirement.goalText, lessons: lessonText, skillId, skillBody: body,
              // 证据参与 inputFingerprint：指纹语义是「本次实际发出的 prompt」，证据变化时重试即重跑。
              ...(options.effectEvidence ? { effectEvidence: options.effectEvidence } : {}) }) };
          await save({ inputFingerprint: createHash('sha256').update(JSON.stringify(modelInput)).digest('hex') });
          const draft = await runModel!(modelInput);
          if (options.signal?.aborted) throw new DOMException('cancelled', 'AbortError');
          const parsed = parsePatchDraft(draft);
          if (parsed === 'skip') { await save({ state: 'declined' }); result.skipped.push(`model_declined:${skillId}`); return; }
          if (!parsed) throw new Error('patch_draft_invalid');
          // Save the exact prepared payload BEFORE Task4A staging can commit or lose its response.
          await save({ state: 'drafted', draft: { skillId, preparedId: prepared.id,
            rationale: `${parsed.rationale ? `${parsed.rationale}；` : ''}任务复盘教训：${lessonText}`.slice(0, 2_000),
            evidenceRefs: [`execution:${selected.episodeId}`], patch: parsed.patch } });
        }
        if (options.signal?.aborted) throw new DOMException('cancelled', 'AbortError');
        const outcome = await propose(userId, receipt!.draft as Parameters<typeof proposeSkillEvolution>[1]);
        await save({ state: outcome.status, proposalId: outcome.proposalId });
        if (outcome.status === 'staged') result.staged.push({ skillId, proposalId: outcome.proposalId });
        else result.rejected.push({ skillId, reasons: outcome.reasons });
      } catch (error) {
        await save({ state: options.signal?.aborted ? 'cancelled' : 'failed', reason: (error as Error).message });
        log.warn('skill evolution signal deferred', { userId, requirementId: requirement.id, skillId });
        result.skipped.push(`${(error as Error).name === 'AbortError' ? 'cancelled' : (error as Error).message}:${skillId}`);
      }
    });
  }
  return result;
}
