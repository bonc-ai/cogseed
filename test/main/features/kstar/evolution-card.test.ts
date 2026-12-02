import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const ontologyEvolution = vi.hoisted(() => ({ evolveOntologyFromReview: vi.fn() }));
vi.mock('../../../../src/main/features/kstar/evolution-ontology', () => ({
  evolveOntologyFromReview: ontologyEvolution.evolveOntologyFromReview,
}));

let tmp: string;
let previous: string | undefined;
const UID = 'user-evolution-card';

beforeEach(() => {
  vi.resetModules();
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cogseed-kstar-evolution-card-'));
  previous = process.env.COGSEED_WORKSPACE_ROOT;
  process.env.COGSEED_WORKSPACE_ROOT = tmp;
});

afterEach(() => {
  if (previous === undefined) delete process.env.COGSEED_WORKSPACE_ROOT;
  else process.env.COGSEED_WORKSPACE_ROOT = previous;
  fs.rmSync(tmp, { recursive: true, force: true });
});

async function seed(attribution: 'skill_gap' | 'rule_gap' = 'skill_gap') {
  const requirements = await import('../../../../src/main/features/kstar/requirement-store');
  const episodes = await import('../../../../src/main/features/kstar/episode-store');
  const reviews = await import('../../../../src/main/features/kstar/review-service');
  const task = requirements.createKstarTaskRecord(UID, { conversationId: 'gconv-card', title: 'Evolution card task' });
  const requirement = requirements.createKstarRequirementRecord(UID, {
    taskId: task.id, conversationId: 'gconv-card', userMessageIds: ['msg-card'],
    title: 'Evolution card requirement', goalText: 'Fix the login bug and make tests pass.',
  });
  const episodeId = 'kse-card-1';
  await episodes.writeKstarEpisode(UID, {
    schemaVersion: 1, ownerId: UID, id: episodeId, sessionId: 'gconv-card',
    taskRunId: 'run-card', requirementId: requirement.id, projectionId: 'proj-card', forecastId: 'fc-card',
    k: { memoryRefs: [], contextRefs: [], abilityAssetRefs: [] }, s: {},
    t: { userGoal: requirement.goalText, constraints: [] },
    a: { toolCalls: [{ name: 'write_file', status: 'ok' }], agentActions: [] },
    r: { status: 'completed', finalText: 'Fixed.', producedFiles: ['auth.ts'] },
    evidenceRefs: [{ kind: 'execution', id: 'run-card' }],
    createdAt: '2026-11-12T00:00:00.000Z', updatedAt: '2026-11-12T00:01:00.000Z',
  });
  const initial = reviews.createInitialKstarReview(await episodes.readKstarEpisode(UID, episodeId) as never);
  const review = await reviews.saveKstarReviewRecord(UID, {
    ...initial,
    outcome: 'worse_than_expected',
    attribution,
    reason: 'The skill lacked a rollback step.',
    confidence: 0.8,
    reviewState: 'confirmed',
    reviewStatus: 'confirmed',
    lesson: 'Add a rollback step before closing the task.',
  });
  await requirements.replaceKstarRequirement(UID, {
    ...requirement,
    status: 'closed',
    episodeIds: [episodeId],
    projectionId: 'proj-card',
    forecastId: 'fc-card',
    closedAt: '2026-11-12T00:02:00.000Z',
  });
  return { requirementId: requirement.id, episodeId, review };
}

describe('KSTAR evolution card', () => {
  it('creates one idempotent card after requirement closure and records review evidence', async () => {
    const { requirementId, episodeId, review } = await seed();
    const cards = await import('../../../../src/main/features/kstar/evolution-card');

    const first = await cards.notifyRequirementSettled(UID, requirementId, 'requirement_closed');
    const second = await cards.notifyRequirementSettled(UID, requirementId, 'requirement_closed');

    expect(first?.id).toBe(`kev-${requirementId}`);
    expect(first?.status).toBe('collecting');
    expect(first?.reviewIds).toEqual([review.id]);
    expect(first?.evidence.episodeIds).toEqual([episodeId]);
    expect(first?.attempts).toEqual([]);
    expect(second?.fingerprint).toBe(first?.fingerprint);
    const listed = await cards.listEvolutionCards(UID);
    expect(listed).toHaveLength(1);
  });

  it('verifies a KSTAR formation candidate against card, episode and review', async () => {
    const { requirementId, episodeId, review } = await seed();
    const cards = await import('../../../../src/main/features/kstar/evolution-card');
    const provenance = await import('../../../../src/main/features/recall/kstar-formation-provenance');
    const card = await cards.notifyRequirementSettled(UID, requirementId, 'requirement_closed');
    expect(card).not.toBeNull();

    const candidate = {
      proposalTarget: 'ontology' as const,
      suggestedType: 'rule' as const,
      ontologyFormation: {},
      learningProvenance: { episodeId, projectionId: 'proj-card', ruleRefs: [], attribution: 'rule_gap' as const },
      kstarProvenance: {
        schemaVersion: 1 as const,
        cardId: card!.id,
        requirementId,
        episodeIds: [episodeId],
        reviewIds: [review.id],
        attempt: 1,
        target: 'ontology' as const,
        createdAt: '2026-11-12T00:03:00.000Z',
      },
    };

    await expect(provenance.verifyKstarFormationCandidate(UID, candidate as never)).resolves.toMatchObject({
      cardId: card!.id, requirementId, episodeIds: [episodeId], reviewIds: [review.id],
    });
    await expect(provenance.verifyKstarFormationCandidate(UID, {
      ...candidate,
      kstarProvenance: { ...candidate.kstarProvenance, cardId: 'kev-other' },
    } as never)).rejects.toThrow('card identity mismatch');
    await expect(provenance.verifyKstarFormationCandidate(UID, {
      ...candidate,
      kstarProvenance: { ...candidate.kstarProvenance, episodeIds: ['kse-other'] },
    } as never)).rejects.toThrow('episode mismatch');
    await expect(provenance.verifyKstarFormationCandidate(UID, {
      ...candidate,
      kstarProvenance: { ...candidate.kstarProvenance, target: 'skill' },
    } as never)).rejects.toThrow('target mismatch');
  });

  it('stops automatic retries once blocked attempts reach the ceiling', async () => {
    const { requirementId } = await seed();
    const cards = await import('../../../../src/main/features/kstar/evolution-card');
    const created = await cards.notifyRequirementSettled(UID, requirementId, 'manual');
    const now = new Date().toISOString();
    const attempt = (index: number) => ({
      attempt: index, trigger: 'nightly_catchup' as const, at: now, fingerprint: created!.fingerprint || '',
      reviewIds: [], episodeIds: [], outcome: 'blocked' as const,
      reasons: ['invalid_ontology_proposal'], targets: [],
    });
    const blocked = await cards.replaceEvolutionCard(UID, {
      ...created!, status: 'blocked', attempts: [1, 2, 3].map(attempt), updatedAt: now,
    });
    expect(cards.isEvolutionRetryExhausted(blocked)).toBe(true);
    const twoAttempts = await cards.replaceEvolutionCard(UID, {
      ...blocked, attempts: blocked.attempts.slice(0, 2), updatedAt: now,
    });
    expect(cards.isEvolutionRetryExhausted(twoAttempts)).toBe(false);
    expect(cards.isEvolutionRetryExhausted({ ...twoAttempts, status: 'applied' })).toBe(false);
  });

  it('stores blocked proposal details on the ontology target', async () => {
    ontologyEvolution.evolveOntologyFromReview.mockResolvedValue({
      status: 'blocked',
      candidateId: 'ksk-blocked',
      commandId: 'formation-blocked',
      baselineRevision: 80,
      requiresTReview: false,
      reason: 'invalid_ontology_proposal',
      blockedDetails: [{ code: 'invalid_ontology_proposal', message: 'evidence: too_small' }],
    });
    const { requirementId } = await seed('rule_gap');
    const settings = await import('../../../../src/main/features/recall/capture-settings');
    await settings.updateRecallCaptureSettings(UID, { enabled: true });
    const cards = await import('../../../../src/main/features/kstar/evolution-card');
    await cards.notifyRequirementSettled(UID, requirementId, 'manual');
    const evaluate = await import('../../../../src/main/features/kstar/evolution-evaluate');
    const result = await evaluate.runKstarEvolutionForRequirement(UID, requirementId, {
      trigger: 'manual', runModel: async () => 'unused',
    });
    expect(result?.status).toBe('blocked');
    expect(result?.targets.find((row) => row.kind === 'ontology')).toMatchObject({
      kind: 'ontology',
      failureCode: 'invalid_ontology_proposal',
      failureDetails: [{ code: 'invalid_ontology_proposal', message: 'evidence: too_small' }],
    });
  });

  it('does not create a card for a settled requirement that has no episode', async () => {
    const requirements = await import('../../../../src/main/features/kstar/requirement-store');
    const cards = await import('../../../../src/main/features/kstar/evolution-card');
    const task = requirements.createKstarTaskRecord(UID, { conversationId: 'gconv-no-input', title: 'No input task' });
    const requirement = requirements.createKstarRequirementRecord(UID, {
      taskId: task.id,
      conversationId: 'gconv-no-input',
      userMessageIds: ['msg-no-input'],
      title: 'No input requirement',
      goalText: 'Nothing ran yet.',
    });
    await requirements.replaceKstarTask(UID, { ...task, requirementIds: [requirement.id], currentRequirementId: requirement.id });
    await requirements.replaceKstarRequirement(UID, { ...requirement, status: 'closed', closedAt: '2026-12-01T00:00:00.000Z' });

    const card = await cards.notifyRequirementSettled(UID, requirement.id, 'nightly_catchup');
    expect(card).toBeNull();
    await expect(cards.readEvolutionCard(UID, cards.evolutionCardId(requirement.id))).resolves.toBeNull();
  });

  it('retires legacy no-input blocked cards without touching real blocked faults', async () => {
    const requirements = await import('../../../../src/main/features/kstar/requirement-store');
    const cards = await import('../../../../src/main/features/kstar/evolution-card');
    const task = requirements.createKstarTaskRecord(UID, { conversationId: 'gconv-retire', title: 'Retire task' });
    const seedRequirement = async (cid: string, episodeIds: string[]) => {
      const requirement = requirements.createKstarRequirementRecord(UID, {
        taskId: task.id, conversationId: cid, userMessageIds: [`msg-${cid}`], title: cid, goalText: cid,
      });
      await requirements.replaceKstarRequirement(UID, {
        ...requirement, status: 'closed', closedAt: '2026-12-01T00:00:00.000Z', episodeIds,
      });
      return requirement;
    };
    const seedBlocked = async (requirementId: string) => {
      await cards.replaceEvolutionCard(UID, {
        schemaVersion: 1, ownerId: UID, id: cards.evolutionCardId(requirementId), requirementId,
        status: 'blocked', riskClass: 'none', reviewIds: [], evidence: { episodeIds: [] }, targets: [],
        attempts: [{
          attempt: 1, trigger: 'nightly_catchup', at: '2026-12-01T00:00:00.000Z', fingerprint: `fp-${requirementId}`,
          reviewIds: [], episodeIds: [], outcome: 'blocked', reasons: ['no_review'], targets: [],
        }],
        fingerprint: `fp-${requirementId}`,
        createdAt: '2026-12-01T00:00:00.000Z', updatedAt: '2026-12-01T00:00:00.000Z',
      } as never);
    };
    const emptyRequirement = await seedRequirement('gconv-retire-empty', []);
    await seedBlocked(emptyRequirement.id);
    const faultedRequirement = await seedRequirement('gconv-retire-faulted', ['kse-real']);
    await seedBlocked(faultedRequirement.id);

    expect(await cards.retireNoInputEvolutionCards(UID)).toBe(1);
    expect((await cards.readEvolutionCard(UID, cards.evolutionCardId(emptyRequirement.id)))?.status).toBe('no_change');
    expect((await cards.readEvolutionCard(UID, cards.evolutionCardId(faultedRequirement.id)))?.status).toBe('blocked');
  });
});
