import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const UID = 'user-kstar-validation-root';
let tmp: string;
let previous: string | undefined;

beforeEach(async () => {
  vi.resetModules();
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kstar-validation-root-'));
  previous = process.env.COGSEED_WORKSPACE_ROOT;
  process.env.COGSEED_WORKSPACE_ROOT = tmp;
  (await import('../../../../src/main/features/users')).activateUser(UID);
});

afterEach(async () => {
  vi.restoreAllMocks();
  await (await import('../../../helpers/drain-main-runtime')).drainMainRuntimeForTest(UID);
  if (previous === undefined) delete process.env.COGSEED_WORKSPACE_ROOT;
  else process.env.COGSEED_WORKSPACE_ROOT = previous;
  fs.rmSync(tmp, { recursive: true, force: true });
});

async function seedMdFormation() {
  const requirements = await import('../../../../src/main/features/kstar/requirement-store');
  const episodes = await import('../../../../src/main/features/kstar/episode-store');
  const reviews = await import('../../../../src/main/features/kstar/review-service');
  const store = await import('../../../../src/main/features/recall/store');
  const { conversationLayout } = await import('../../../../src/main/util/project-layout');
  const { writeJson, appendJsonlAtomic } = await import('../../../../src/main/storage');
  const { cognitionMessageSourceRef } = await import('../../../../src/main/features/recall/source-locator');
  const { createOntologyMd } = await import('../../../../src/main/features/cognition/ontology-md/store');

  await createOntologyMd(UID, { id: 'personal', title: 'Personal Ontology', scope: 'personal', access: 'task' });

  const cid = 'gconv-val';
  const mid = 'msg-val';
  const now = '2026-11-12T00:00:00.000Z';
  const layout = conversationLayout(UID, cid, null);
  const conversation = {
    ownerId: UID, conversation_id: cid, title: 'Validation fixture', kind: 'normal',
    agent_id: '', skill_id: '', session_id: `gconv-${cid}`, created_at: now, updated_at: now,
  };
  await writeJson(layout.metaFile, conversation);
  await writeJson(layout.indexFile, [conversation]);
  const message = { id: mid, ts: now, from: 'user', to: ['commander'], text: 'Always verify output before delivery.' };
  await appendJsonlAtomic(layout.messageFile, message);
  const source = cognitionMessageSourceRef(cid, message);

  const task = requirements.createKstarTaskRecord(UID, { conversationId: cid, title: 'Validation task' });
  let requirement = requirements.createKstarRequirementRecord(UID, {
    taskId: task.id, conversationId: cid, userMessageIds: [mid], title: 'Validation req', goalText: message.text,
  });
  requirement = {
    ...requirement, status: 'closed', episodeIds: ['kse-val-1'],
    projectionId: 'proj-val', projectionIds: ['proj-val'], closedAt: now,
  };
  await requirements.replaceKstarTask(UID, { ...task, status: 'closed', requirementIds: [requirement.id] });
  await requirements.replaceKstarRequirement(UID, requirement);
  await store.writeRecallJsonRecord(UID, 'projections', 'proj-val', {
    schemaVersion: 2, ownerId: UID, id: 'proj-val', taskRunId: task.id, conversationId: cid,
    purpose: 'report', authorization: 'not_required', assetIds: [], sourceRefs: [source],
    omittedRefs: [], status: 'confirmed', createdAt: now,
  });

  const episode = await episodes.writeKstarEpisode(UID, {
    schemaVersion: 1, ownerId: UID, id: 'kse-val-1', sessionId: cid, taskId: task.id,
    requirementId: requirement.id, projectionId: 'proj-val',
    k: { memoryRefs: [], contextRefs: [], abilityAssetRefs: [] }, s: {},
    t: { userGoal: requirement.goalText, constraints: [] },
    a: { toolCalls: [], agentActions: [] },
    r: { status: 'completed', finalText: 'Missing verification.', producedFiles: [] },
    evidenceRefs: [source], createdAt: now, updatedAt: now,
  });
  const review = await reviews.saveKstarReviewRecord(UID, {
    ...reviews.createInitialKstarReview(episode),
    outcome: 'worse_than_expected',
    attribution: 'rule_gap',
    inferenceMethod: 'deterministic',
    reason: 'Missing verification.',
    confidence: 0.9,
    reviewState: 'confirmed',
    reviewStatus: 'confirmed',
    lesson: 'Always verify output before delivery.',
  }, episode.evidenceRefs);

  const cards = await import('../../../../src/main/features/kstar/evolution-card');
  const card = (await cards.notifyRequirementSettled(UID, requirement.id, 'requirement_closed'))!;
  await (await import('../../../../src/main/features/recall/capture-settings')).updateRecallCaptureSettings(UID, {
    enabled: true, kstarDraftsEnabled: true,
  });
  return { card, requirement, task, episode, review };
}

describe('KSTAR evolution validation root-cause fixes', () => {
  it('blocks malformed or unauthorized ONTOLOGY.md proposals and sensitive content deterministically', async () => {
    const f = await seedMdFormation();
    const { evolveOntologyFromReview } = await import('../../../../src/main/features/kstar/evolution-ontology');
    const { listCognitionScanProposals } = await import('../../../../src/main/features/cognition/scan/store');

    const badPayloads = [
      // Unknown evidence label
      { ontologyId: 'personal', summary: 's', evidence: ['kstar-review:forged'], mutation: { kind: 'upsertRule', title: 'R', body: 'B' } },
      // Missing ontology
      { ontologyId: 'non-existent', summary: 's', evidence: [`kstar-review:${f.review.id}`], mutation: { kind: 'upsertRule', title: 'R', body: 'B' } },
      // Empty rule body
      { ontologyId: 'personal', summary: 's', evidence: [`kstar-review:${f.review.id}`], mutation: { kind: 'upsertRule', title: 'R', body: '' } },
    ];
    for (const payload of badPayloads) {
      const res = await evolveOntologyFromReview(UID, { ...f, attempt: 1 }, {
        runModel: async () => JSON.stringify(payload),
      });
      expect(res).toEqual({ status: 'blocked', reason: 'invalid_ontology_md_proposal' });
    }

    const sensitive = await evolveOntologyFromReview(UID, { ...f, attempt: 1 }, {
      runModel: async () => JSON.stringify({
        ontologyId: 'personal',
        summary: '保存令牌',
        evidence: [`kstar-review:${f.review.id}`],
        mutation: { kind: 'upsertRule', title: '密钥规则', body: 'sk-ant-api03-1234567890abcdef1234567890abcdef' },
      }),
    });
    expect(sensitive).toEqual({ status: 'blocked', reason: 'forbidden_sensitive_content' });
    expect(await listCognitionScanProposals(UID)).toEqual([]);
  });

  it('treats unparsable JSON as retryable model_unavailable rather than permanently blocking', async () => {
    const f = await seedMdFormation();
    const { evolveOntologyFromReview } = await import('../../../../src/main/features/kstar/evolution-ontology');
    const res = await evolveOntologyFromReview(UID, { ...f, attempt: 1 }, {
      runModel: async () => 'not valid json at all',
    });
    expect(res).toEqual({ status: 'failed', reason: 'model_unavailable' });
  });

  it('stops blind retries when the same deterministic validation block repeats across attempts', async () => {
    const f = await seedMdFormation();
    const evaluate = await import('../../../../src/main/features/kstar/evolution-evaluate');
    const cards = await import('../../../../src/main/features/kstar/evolution-card');

    const badDraft = JSON.stringify({
      ontologyId: 'personal',
      summary: 'missing valid evidence',
      evidence: [],
      mutation: { kind: 'upsertRule', title: 'R', body: 'B' },
    });
    const runModel = vi.fn(async () => badDraft);

    const first = await evaluate.evaluateKstarEvolution(UID, f.requirement.id, { trigger: 'manual', runModel });
    expect(first?.status).toBe('blocked');
    expect(first?.attempts).toHaveLength(1);
    expect(first?.checkpoint?.state).toBe('retryable');
    expect(evaluate.isEvolutionPending(first!)).toBe(true);
    expect(runModel).toHaveBeenCalledTimes(1);

    // Second identical deterministic block trips hasRepeatedDeterministicBlock -> retry_exhausted.
    const second = await evaluate.evaluateKstarEvolution(UID, f.requirement.id, { trigger: 'nightly_catchup', runModel });
    expect(second?.status).toBe('blocked');
    expect(second?.attempts).toHaveLength(2);
    expect(second?.checkpoint?.state).toBe('retry_exhausted');
    expect(evaluate.isEvolutionPending(second!)).toBe(false);
    expect(runModel).toHaveBeenCalledTimes(2);

    // Calling again with identical fingerprint must NOT dispatch the model again.
    const third = await evaluate.evaluateKstarEvolution(UID, f.requirement.id, { trigger: 'nightly_catchup', runModel });
    expect(third?.attempts).toHaveLength(2);
    expect(runModel).toHaveBeenCalledTimes(2);
    expect((await cards.readEvolutionCard(UID, f.card.id))?.checkpoint?.state).toBe('retry_exhausted');
  });

  it('never collapses a failed skill target into no_change on the evolution card', async () => {
    const f = await seedMdFormation();
    const reviews = await import('../../../../src/main/features/kstar/review-service');
    await reviews.saveKstarReviewRecord(UID, {
      ...f.review,
      attribution: 'skill_gap',
      skillTarget: { mode: 'existing', skillId: 'demo-skill', reason: 'test target failure' },
    } as Parameters<typeof reviews.saveKstarReviewRecord>[1], f.episode.evidenceRefs);

    const evolutionSkill = await import('../../../../src/main/features/kstar/evolution-skill');
    vi.spyOn(evolutionSkill, 'reconcileSkillsFromReview').mockResolvedValue({
      status: 'failed',
      targets: [],
      reasons: ['target_receipt_unavailable'],
    });
    vi.spyOn(evolutionSkill, 'evolveSkillsFromReview').mockResolvedValue({
      status: 'failed',
      targets: [{
        kind: 'skill',
        skillId: 'demo-skill',
        proposalId: '',
        status: 'failed',
        failureCode: 'proposal_generation_failed',
      }],
      reasons: ['proposal_generation_failed'],
    });

    const evaluate = await import('../../../../src/main/features/kstar/evolution-evaluate');
    const card = await evaluate.evaluateKstarEvolution(UID, f.requirement.id, {
      trigger: 'manual',
      runModel: async () => '{"skip":true}',
    });
    expect(card?.targets.some(t => t.status === 'failed')).toBe(true);
    expect(card?.status).toBe('failed');
    expect(card?.status).not.toBe('no_change');
    expect(card?.evaluatedFingerprint).toBeUndefined();
  });
});
