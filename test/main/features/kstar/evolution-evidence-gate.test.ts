import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { seedKstarFormation, UID } from '../../../helpers/kstar-formation-fixture';

let root: string;
let previous: string | undefined;

beforeEach(async () => {
  vi.resetModules();
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'kstar-evidence-gate-'));
  previous = process.env.COGSEED_WORKSPACE_ROOT;
  process.env.COGSEED_WORKSPACE_ROOT = root;
  (await import('../../../../src/main/features/users')).activateUser(UID);
});

afterEach(async () => {
  await (await import('../../../../src/main/features/kstar/nightly-evolution')).stopKstarEvolution(UID);
  await (await import('../../../helpers/drain-main-runtime')).drainMainRuntimeForTest(UID);
  vi.restoreAllMocks();
  if (previous === undefined) delete process.env.COGSEED_WORKSPACE_ROOT;
  else process.env.COGSEED_WORKSPACE_ROOT = previous;
  fs.rmSync(root, { recursive: true, force: true });
});

async function seedSecondHardEvidenceTask(f: Awaited<ReturnType<typeof seedKstarFormation>>) {
  const requirements = await import('../../../../src/main/features/kstar/requirement-store');
  const episodes = await import('../../../../src/main/features/kstar/episode-store');
  const reviews = await import('../../../../src/main/features/kstar/review-service');
  const now = '2026-12-14T08:00:00.000Z';

  const ep2Id = 'kse-evolution-2';
  const req2 = {
    ...requirements.createKstarRequirementRecord(UID, {
      taskId: f.task.id,
      conversationId: f.requirement.conversationId,
      userMessageIds: ['msg-evolution'],
      title: 'Second task for recurrence',
      goalText: f.requirement.goalText,
    }),
    status: 'closed' as const,
    episodeIds: [ep2Id],
    projectionId: 'proj-evolution',
    projectionIds: ['proj-evolution'],
    closedAt: now,
  };
  await requirements.replaceKstarRequirement(UID, req2);
  await requirements.replaceKstarTask(UID, {
    ...f.task,
    requirementIds: [f.requirement.id, req2.id],
  });

  const ep2 = await episodes.writeKstarEpisode(UID, {
    ...f.episode,
    id: ep2Id,
    requirementId: req2.id,
    r: { ...f.episode.r, status: 'completed', failedToolCount: 1 },
    createdAt: now,
    updatedAt: now,
  });
  const rev2 = await reviews.saveKstarReviewRecord(UID, {
    ...reviews.createInitialKstarReview(ep2),
    outcome: 'worse_than_expected',
    attribution: f.review.attribution,
    reason: f.review.reason,
    lesson: f.review.lesson,
    confidence: 0.9,
    reviewState: 'confirmed',
    reviewStatus: 'confirmed',
    inferenceMethod: 'deterministic',
  });
  return { req2, ep2, rev2 };
}

describe('KSTAR evidence tiering & 2-task recurrence gate', () => {
  it('routes pure model self-evaluation to manual confirmation even when auto approval is requested', async () => {
    const f = await seedKstarFormation({ formalGroupSource: true });
    const { createOntologyMd, readOntologyMd } = await import('../../../../src/main/features/cognition/ontology-md/store');
    await createOntologyMd(UID, { id: 'personal', title: '个人本体', scope: 'personal', access: 'owner_only' });

    const evaluator = await import('../../../../src/main/features/kstar/evolution-evaluate');
    const model = vi.fn(async () => JSON.stringify({
      ontologyId: 'personal',
      summary: '纯模型自评不应自动写入',
      evidence: [`kstar-review:${f.review.id}`],
      mutation: {
        kind: 'upsertRule',
        title: '自评规则',
        condition: '交付报告前',
        body: '附带核查段落。',
      },
    }));

    const card = await evaluator.evaluateKstarEvolution(UID, f.requirement.id, {
      runModel: model,
      trigger: 'manual',
      approvalMode: 'auto',
    });

    expect(card?.status).toBe('awaiting_confirmation');
    expect(card?.approvalMode).toBe('manual');
    expect(card?.evidenceGate).toMatchObject({
      tier: 'model_self_eval',
      signals: [],
      gateReason: 'auto_evolution_retired_manual_only',
    });
    expect(readOntologyMd(UID, 'personal')!.parsed.rules).toHaveLength(0);
  });

  it('keeps proposals awaiting manual confirmation even when hard evidence recurs across 2 distinct tasks, while retaining advisory metadata', async () => {
    const f = await seedKstarFormation({ formalGroupSource: true });
    const { createOntologyMd, readOntologyMd } = await import('../../../../src/main/features/cognition/ontology-md/store');
    await createOntologyMd(UID, { id: 'personal', title: '个人本体', scope: 'personal', access: 'owner_only' });

    const episodes = await import('../../../../src/main/features/kstar/episode-store');
    await episodes.replaceKstarJsonRecord(UID, 'episodes', {
      ...f.episode,
      r: { ...f.episode.r, status: 'completed', failedToolCount: 1 },
    });

    const evaluator = await import('../../../../src/main/features/kstar/evolution-evaluate');
    const makeModel = (revId: string) => vi.fn(async () => JSON.stringify({
      ontologyId: 'personal',
      summary: '交付前核查规则',
      evidence: [`kstar-review:${revId}`],
      mutation: {
        kind: 'upsertRule',
        title: '交付前核查',
        condition: '交付报告前',
        body: '交付前确认关键结果。',
      },
    }));

    // 1st distinct task -> held at awaiting_confirmation with hard_evidence advisory metadata
    const firstCard = await evaluator.evaluateKstarEvolution(UID, f.requirement.id, {
      runModel: makeModel(f.review.id),
      trigger: 'manual',
      approvalMode: 'auto',
    });
    expect(firstCard?.status).toBe('awaiting_confirmation');
    expect(firstCard?.approvalMode).toBe('manual');
    expect(firstCard?.evidenceGate).toMatchObject({
      tier: 'hard_evidence',
      distinctTaskCount: 1,
      minDistinctTasks: 2,
      gateReason: 'auto_evolution_retired_manual_only',
    });
    expect(firstCard?.evidenceGate?.signals).toContain('tool_failure');
    expect(readOntologyMd(UID, 'personal')!.parsed.rules).toHaveLength(0);

    // Re-evaluating the exact same requirement must NOT count as a second distinct task
    const sameTaskRecheck = await evaluator.evaluateKstarEvolution(UID, f.requirement.id, {
      runModel: makeModel(f.review.id),
      trigger: 'manual',
      approvalMode: 'auto',
    });
    expect(sameTaskRecheck?.evidenceGate?.distinctTaskCount).toBe(1);
    expect(readOntologyMd(UID, 'personal')!.parsed.rules).toHaveLength(0);

    // 2nd distinct task -> background auto-evolution is retired so it STILL awaits user confirmation
    const { req2, rev2 } = await seedSecondHardEvidenceTask(f);
    const secondCard = await evaluator.evaluateKstarEvolution(UID, req2.id, {
      runModel: makeModel(rev2.id),
      trigger: 'manual',
      approvalMode: 'auto',
    });
    expect(secondCard?.status).toBe('awaiting_confirmation');
    expect(secondCard?.approvalMode).toBe('manual');
    expect(secondCard?.evidenceGate).toMatchObject({
      tier: 'hard_evidence',
      distinctTaskCount: 2,
      minDistinctTasks: 2,
      gateReason: 'auto_evolution_retired_manual_only',
    });
    expect(readOntologyMd(UID, 'personal')!.parsed.rules.some((r) => r.title === '交付前核查')).toBe(false);
  });

  it('prevents direct skill auto-promotion on pure model self-evaluation', async () => {
    const f = await seedKstarFormation();
    const { classifyEvolutionEvidence } = await import('../../../../src/main/features/kstar/evolution-evidence-gate');
    expect(classifyEvolutionEvidence({ review: f.review, episode: f.episode })).toEqual({
      tier: 'model_self_eval',
      signals: [],
    });

    const userReviewed = { ...f.review, inferenceMethod: 'user' as const };
    expect(classifyEvolutionEvidence({ review: userReviewed, episode: f.episode })).toEqual({
      tier: 'hard_evidence',
      signals: ['user_correction'],
    });
  });
});
