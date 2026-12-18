import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

let root: string;
let previousRoot: string | undefined;
const UID = 'user-confirm-card';

beforeEach(() => {
  vi.resetModules();
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'cogseed-confirm-card-'));
  previousRoot = process.env.COGSEED_WORKSPACE_ROOT;
  process.env.COGSEED_WORKSPACE_ROOT = root;
});

afterEach(() => {
  vi.doUnmock('../../../../src/main/features/kstar/evolution-card');
  if (previousRoot === undefined) delete process.env.COGSEED_WORKSPACE_ROOT;
  else process.env.COGSEED_WORKSPACE_ROOT = previousRoot;
  fs.rmSync(root, { recursive: true, force: true });
});

async function seed(cid: string) {
  const requirements = await import('../../../../src/main/features/kstar/requirement-store');
  const episodes = await import('../../../../src/main/features/kstar/episode-store');
  const reviews = await import('../../../../src/main/features/kstar/review-service');
  const task = requirements.createKstarTaskRecord(UID, { conversationId: cid, title: 'Confirm card task' });
  const requirement = requirements.createKstarRequirementRecord(UID, {
    taskId: task.id, conversationId: cid, userMessageIds: [`msg-${cid}`],
    title: 'Confirm card requirement', goalText: 'Write a verification report.',
  });
  const episodeId = `kse-${cid}`;
  const episode = await episodes.writeKstarEpisode(UID, {
    schemaVersion: 1, ownerId: UID, id: episodeId, sessionId: `gconv-${cid}`,
    taskId: task.id, requirementId: requirement.id, projectionId: `proj-${cid}`, forecastId: `fc-${cid}`,
    k: { memoryRefs: [], contextRefs: [], abilityAssetRefs: [] }, s: {},
    t: { userGoal: requirement.goalText, constraints: [] },
    a: { toolCalls: [{ name: 'write_file', status: 'ok' }], agentActions: [] },
    r: { status: 'completed', finalText: 'Report delivered.', producedFiles: ['report.md'] },
    evidenceRefs: [{ kind: 'execution', id: `run-${cid}` }],
    createdAt: '2026-11-12T00:00:00.000Z', updatedAt: '2026-11-12T00:01:00.000Z',
  });
  const initial = reviews.createInitialKstarReview(episode);
  const review = await reviews.saveKstarReviewRecord(UID, {
    ...initial,
    outcome: 'worse_than_expected', attribution: 'skill_gap',
    reason: 'The report missed the verification section.', confidence: 0.8,
    reviewState: 'confirmed', reviewStatus: 'confirmed',
    lesson: 'Always include the verification section.',
  });
  await requirements.replaceKstarRequirement(UID, {
    ...requirement, episodeIds: [episodeId],
    projectionId: `proj-${cid}`, forecastId: `fc-${cid}`,
  });
  return { requirement, episode, review };
}

describe('review confirmation creates an evolution card', () => {
  it('creates exactly one card after requirement closure', async () => {
    const { requirement, review } = await seed('cid-closed');
    const closure = await import('../../../../src/main/features/kstar/requirement-closure');
    const cards = await import('../../../../src/main/features/kstar/evolution-card');

    await closure.closeKstarRequirement(UID, {
      requirementId: requirement.id,
      userFeedback: { verdict: 'partial', text: 'Include verification next time.' },
    });

    const first = await cards.readEvolutionCard(UID, cards.evolutionCardId(requirement.id));
    const second = await cards.readEvolutionCard(UID, cards.evolutionCardId(requirement.id));
    expect(first).not.toBeNull();
    expect(first?.reviewIds).toContain(review.id);
    expect(first?.evidence.episodeIds).toContain(review.episodeId);
    expect(second?.fingerprint).toBe(first?.fingerprint);
    expect(await cards.listEvolutionCards(UID)).toHaveLength(1);
  });

  it('does not create a card for a skip verdict that does not close the requirement', async () => {
    const { requirement, episode } = await seed('cid-skip');
    const closure = await import('../../../../src/main/features/kstar/task-closure');
    const cards = await import('../../../../src/main/features/kstar/evolution-card');

    await closure.confirmKstarReview(UID, episode.id, { verdict: 'skip' });
    expect(await cards.readEvolutionCard(UID, cards.evolutionCardId(requirement.id))).toBeNull();
  });

  it('upstream user skip preserves the inferred conclusion and reusable lesson', async () => {
    const { episode, review } = await seed('cid-skip-preserve');
    const closure = await import('../../../../src/main/features/kstar/task-closure');
    const reviews = await import('../../../../src/main/features/kstar/review-service');
    await closure.confirmKstarReview(UID, episode.id, { verdict: 'skip' });
    const outcomes = await import('../../../../src/main/features/kstar/improvement-outcome');
    await vi.waitFor(async () => expect(await outcomes.readKstarImprovementOutcome(UID, episode.id)).not.toBeNull());
    expect(await reviews.readKstarReview(UID, episode.id)).toMatchObject({
      reviewStatus: 'skipped', reviewState: 'unknown', needsConfirmation: false, inferenceMethod: 'user',
      outcome: review.outcome, attribution: review.attribution, deltaR: review.deltaR, deltaA: review.deltaA,
      confidence: review.confidence, lesson: review.lesson,
    });
  });

  it('keeps closure successful when card settling fails', async () => {
    const { requirement } = await seed('cid-failure');
    vi.doMock('../../../../src/main/features/kstar/evolution-card', () => ({
      notifyRequirementSettled: async () => { throw new Error('simulated card failure'); },
    }));
    const closure = await import('../../../../src/main/features/kstar/requirement-closure');
    await expect(closure.closeKstarRequirement(UID, {
      requirementId: requirement.id,
      userFeedback: { verdict: 'partial' },
    })).resolves.toMatchObject({ id: requirement.id, status: 'closed' });
  });
});
