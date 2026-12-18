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
});


async function pr314NoInputFixture(legacy = false) {
  (await import('../../../../src/main/features/users')).activateUser(UID);
  const requirements = await import('../../../../src/main/features/kstar/requirement-store');
  const cards = await import('../../../../src/main/features/kstar/evolution-card');
  const task = requirements.createKstarTaskRecord(UID, { conversationId: 'cid-pr314-noinput', title: 'Empty task' });
  const requirement = requirements.createKstarRequirementRecord(UID, { taskId: task.id, conversationId: task.conversationId,
    userMessageIds: ['msg-pr314-noinput'], title: 'Empty task', goalText: 'No delivered episode' });
  await requirements.replaceKstarTask(UID, { ...task, requirementIds: [requirement.id] });
  await requirements.replaceKstarRequirement(UID, { ...requirement, status: 'closed', closedAt: '2026-12-01T00:00:00.000Z',
    projectionIds: ['proj-pr314-noinput'] });
  const card: import('../../../../src/main/features/kstar/evolution-card').KstarEvolutionCardRecord = {
    schemaVersion: 1, ownerId: UID, id: cards.evolutionCardId(requirement.id), requirementId: requirement.id,
    status: 'blocked', riskClass: 'none', reviewIds: [], evidence: { episodeIds: [] }, targets: [], fingerprint: 'legacy-noinput',
    attempts: [{ attempt: 1, trigger: 'nightly_catchup', at: '2026-12-01T00:01:00.000Z', fingerprint: 'legacy-noinput',
      reviewIds: [], episodeIds: [], outcome: 'blocked', reasons: ['no_episode'], targets: [] }],
    createdAt: '2026-12-01T00:00:00.000Z', updatedAt: '2026-12-01T00:01:00.000Z' };
  if (legacy) await cards.replaceEvolutionCard(UID, card);
  return { cards, requirements, task, requirement, card };
}

describe('PR314 noinput', () => {
  it('does not create a card for a requirement with no delivered episode', async () => {
    const f = await pr314NoInputFixture();
    expect(await f.cards.notifyRequirementSettled(UID, f.requirement.id, 'nightly_catchup')).toBeNull();
    expect(await f.cards.readEvolutionCard(UID, f.card.id)).toBeNull();
  });

  it('retires only an empty legacy blocked card and preserves real fault records', async () => {
    const f = await pr314NoInputFixture(true);
    expect(f.cards.retireNoInputEvolutionCards).toBeTypeOf('function');
    expect(await f.cards.retireNoInputEvolutionCards(UID)).toBe(1);
    expect((await f.cards.readEvolutionCard(UID, f.card.id))?.status).toBe('no_change');
    const fault = await f.cards.replaceEvolutionCard(UID, { ...f.card,
      targets: [{ kind: 'skill', skillId: 'faulted-skill', proposalId: 'faulted-proposal', status: 'failed', failureCode: 'real_fault' }] });
    expect(await f.cards.retireNoInputEvolutionCards(UID)).toBe(0);
    expect(await f.cards.readEvolutionCard(UID, f.card.id)).toEqual(fault);
  });

  it('re-reads a card under its existing lifecycle lock before retiring so a new real decision survives', async () => {
    const f = await pr314NoInputFixture(true);
    expect(f.cards.retireNoInputEvolutionCards).toBeTypeOf('function');
    const { fileEditLock } = await import('../../../../src/main/util/locks');
    const { kstarRecordPath } = await import('../../../../src/main/features/kstar/paths');
    const lock = fileEditLock(kstarRecordPath(UID, 'evolution-cards', f.card.id) + '.evolution');
    const release = await lock.acquire();
    const actual = lock.runExclusive.bind(lock); let entered = false;
    const spy = vi.spyOn(lock, 'runExclusive').mockImplementation((...args) => { entered = true; return actual(...args); });
    const pending = f.cards.retireNoInputEvolutionCards(UID);
    let expected: typeof f.card | undefined;
    try {
      await vi.waitFor(() => expect(entered).toBe(true));
      expected = await f.cards.replaceEvolutionCard(UID, { ...f.card, status: 'awaiting_confirmation', fingerprint: 'new-real-input',
        targets: [{ kind: 'skill', skillId: 'new-skill', proposalId: 'new-candidate', status: 'awaiting_confirmation' }] });
    } finally { release(); spy.mockRestore(); }
    expect(await pending).toBe(0);
    expect(await f.cards.readEvolutionCard(UID, f.card.id)).toEqual(expected);
  });

  it('repairs historical exact membership before deciding that a blocked card has no input', async () => {
    const f = await pr314NoInputFixture(true);
    const episodes = await import('../../../../src/main/features/kstar/episode-store');
    await episodes.writeKstarEpisode(UID, { schemaVersion: 1, ownerId: UID, id: 'kse-pr314-recover-input',
      sessionId: 'gconv-cid-pr314-noinput', taskId: f.task.id, requirementId: f.requirement.id,
      projectionId: 'proj-pr314-noinput', taskRunId: 'run-pr314-recover-input', runtimeSessionId: 'grun-pr314-recover-input',
      k: { memoryRefs: [], contextRefs: [], abilityAssetRefs: [] }, s: {}, t: { userGoal: f.requirement.goalText, constraints: [] },
      a: { toolCalls: [], agentActions: [] }, r: { status: 'completed', producedFiles: [], finalText: 'Real delivered episode' },
      evidenceRefs: [], createdAt: '2026-12-01T00:00:00.000Z', updatedAt: '2026-12-01T00:01:00.000Z' });
    const closure = await import('../../../../src/main/features/kstar/task-closure');
    expect(closure.reconcileNoInputEvolutionCards).toBeTypeOf('function');
    expect(await closure.reconcileNoInputEvolutionCards(UID)).toBe(0);
    expect((await f.requirements.readKstarRequirement(UID, f.requirement.id))?.episodeIds).toEqual(['kse-pr314-recover-input']);
    expect((await f.cards.readEvolutionCard(UID, f.card.id))?.status).toBe('blocked');
  });
});
