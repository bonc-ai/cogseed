import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { UID, MODULE_ID, seedKstarFormation, ruleProposal } from '../../../helpers/kstar-formation-fixture';
let tmp: string, previous: string | undefined;
beforeEach(() => { vi.resetModules(); tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kstar-ontology-')); previous = process.env.COGSEED_WORKSPACE_ROOT; process.env.COGSEED_WORKSPACE_ROOT = tmp; });
afterEach(async () => { vi.restoreAllMocks(); await (await import('../../../helpers/drain-main-runtime')).drainMainRuntimeForTest(UID); if (previous === undefined) delete process.env.COGSEED_WORKSPACE_ROOT; else process.env.COGSEED_WORKSPACE_ROOT = previous; fs.rmSync(tmp, { recursive: true, force: true }); });
const evolve = async (f: Awaited<ReturnType<typeof seedKstarFormation>>, runModel?: (input: { systemPrompt: string; message: string }) => Promise<string>, signal?: AbortSignal) =>
  (await import('../../../../src/main/features/kstar/evolution-ontology')).evolveOntologyFromReview(UID, { ...f, attempt: 1 }, { runModel, signal });
describe('draft-only KSTAR ontology evolution', () => {
  it('rejects promoting a draft candidate whose review is still unconfirmed', async () => {
    const f = await seedKstarFormation();
    const reviews = await import('../../../../src/main/features/kstar/review-service');
    await reviews.saveKstarReviewRecord(UID, {
      ...f.review, reviewState: 'inferred', reviewStatus: 'pending', confirmedAt: undefined,
    } as Parameters<typeof reviews.saveKstarReviewRecord>[1], f.episode.evidenceRefs);
    const evaluator = await import('../../../../src/main/features/kstar/evolution-evaluate');
    const service = await import('../../../../src/main/features/recall/candidate-service');
    const model = vi.fn(async () => JSON.stringify(ruleProposal(f.review.id, f.episode.id)));
    await evaluator.evaluateKstarEvolution(UID, f.requirement.id, { runModel: model, trigger: 'manual' });
    const candidate = (await service.listRecallCandidates(UID))
      .find(row => row.kstarProvenance?.draftPendingReviewConfirmation === true)!;
    const provenance = await import('../../../../src/main/features/recall/kstar-formation-provenance');
    await expect(provenance.verifyKstarFormationCandidate(UID, candidate))
      .rejects.toThrow('KSTAR draft requires an accepted review before promotion');
  });

  it('drafts an unconfirmed review into a candidate and confirms it only on promotion', async () => {
    const f = await seedKstarFormation();
    const reviews = await import('../../../../src/main/features/kstar/review-service');
    await reviews.saveKstarReviewRecord(UID, {
      ...f.review, reviewState: 'inferred', reviewStatus: 'pending', confirmedAt: undefined,
    } as Parameters<typeof reviews.saveKstarReviewRecord>[1], f.episode.evidenceRefs);
    const settings = await import('../../../../src/main/features/recall/capture-settings');
    await settings.updateRecallCaptureSettings(UID, { kstarDraftsEnabled: false });
    const evaluator = await import('../../../../src/main/features/kstar/evolution-evaluate');
    const service = await import('../../../../src/main/features/recall/candidate-service');
    const model = vi.fn(async () => JSON.stringify(ruleProposal(f.review.id, f.episode.id)));
    const card = await evaluator.evaluateKstarEvolution(UID, f.requirement.id, { runModel: model, trigger: 'manual' });
    expect(card?.status).toBe('awaiting_confirmation');
    const candidate = (await service.listRecallCandidates(UID))
      .find(row => row.kstarProvenance?.draftPendingReviewConfirmation === true);
    expect(candidate).toMatchObject({ status: 'pending_review' });
    expect(await reviews.readKstarReview(UID, f.episode.id)).toMatchObject({ reviewStatus: 'pending' });
    const ontology = await import('../../../../src/main/features/cognition/ontology/service');
    expect(ontology.readOntologyDocument(UID).records['rule-kstar-verify']).toBeUndefined();

    const promoted = await service.confirmRecallOntologyCandidate(UID, candidate!.id);
    expect(promoted.candidate.status).toBe('integrated');
    expect(await reviews.readKstarReview(UID, f.episode.id))
      .toMatchObject({ reviewStatus: 'confirmed', reviewState: 'confirmed' });
    const cards = await import('../../../../src/main/features/kstar/evolution-card');
    const settled = await cards.readEvolutionCard(UID, f.card.id);
    expect(settled?.status).toBe('applied');
    expect(settled?.evaluatedFingerprint).toBe(settled?.fingerprint);
    expect(ontology.readOntologyDocument(UID).records['rule-kstar-verify']).toBeDefined();
  });

  it('rejects the candidate before retiring its review and heals a failed review write on retry', async () => {
    const f = await seedKstarFormation();
    const reviews = await import('../../../../src/main/features/kstar/review-service');
    await reviews.saveKstarReviewRecord(UID, {
      ...f.review, reviewState: 'inferred', reviewStatus: 'pending', confirmedAt: undefined,
    } as Parameters<typeof reviews.saveKstarReviewRecord>[1], f.episode.evidenceRefs);
    const evaluator = await import('../../../../src/main/features/kstar/evolution-evaluate');
    const service = await import('../../../../src/main/features/recall/candidate-service');
    const model = vi.fn(async () => JSON.stringify(ruleProposal(f.review.id, f.episode.id)));
    await evaluator.evaluateKstarEvolution(UID, f.requirement.id, { runModel: model, trigger: 'manual' });
    const candidate = (await service.listRecallCandidates(UID))
      .find(row => row.kstarProvenance?.draftPendingReviewConfirmation === true)!;

    const paths = await import('../../../../src/main/features/kstar/paths');
    const reviewPath = paths.kstarReviewPath(UID, f.review.id);
    const reviewBackup = fs.readFileSync(reviewPath);
    fs.writeFileSync(reviewPath, '{broken');
    await expect(service.rejectRecallCandidate(UID, candidate.id, 'Not useful.')).rejects.toThrow();
    expect((await service.readRecallCandidate(UID, candidate.id))?.status).toBe('rejected');

    fs.writeFileSync(reviewPath, reviewBackup);
    await service.rejectRecallCandidate(UID, candidate.id, 'Not useful.');
    expect(await reviews.readKstarReview(UID, f.episode.id))
      .toMatchObject({ reviewStatus: 'skipped', reviewState: 'unknown' });
  });

  it('leaves the review pending when a draft candidate cannot be approved', async () => {
    const f = await seedKstarFormation();
    const reviews = await import('../../../../src/main/features/kstar/review-service');
    await reviews.saveKstarReviewRecord(UID, {
      ...f.review, reviewState: 'inferred', reviewStatus: 'pending', confirmedAt: undefined,
    } as Parameters<typeof reviews.saveKstarReviewRecord>[1], f.episode.evidenceRefs);
    const evaluator = await import('../../../../src/main/features/kstar/evolution-evaluate');
    const service = await import('../../../../src/main/features/recall/candidate-service');
    const model = vi.fn(async () => JSON.stringify(ruleProposal(f.review.id, f.episode.id)));
    await evaluator.evaluateKstarEvolution(UID, f.requirement.id, { runModel: model, trigger: 'manual' });
    const candidate = (await service.listRecallCandidates(UID))
      .find(row => row.kstarProvenance?.draftPendingReviewConfirmation === true)!;
    const store = await import('../../../../src/main/features/recall/store');
    await store.updateRecallJsonRecord(UID, 'candidates', candidate.id,
      row => ({ ...row!, expiresAt: '2000-01-01T00:00:00.000Z' }));

    await expect(service.confirmRecallOntologyCandidate(UID, candidate.id)).rejects.toThrow('candidate expired');
    expect(await reviews.readKstarReview(UID, f.episode.id))
      .toMatchObject({ reviewStatus: 'pending', reviewState: 'inferred' });
  });

  it('retires the review and card when the draft candidate is rejected', async () => {
    const f = await seedKstarFormation();
    const reviews = await import('../../../../src/main/features/kstar/review-service');
    await reviews.saveKstarReviewRecord(UID, {
      ...f.review, reviewState: 'inferred', reviewStatus: 'pending', confirmedAt: undefined,
    } as Parameters<typeof reviews.saveKstarReviewRecord>[1], f.episode.evidenceRefs);
    const evaluator = await import('../../../../src/main/features/kstar/evolution-evaluate');
    const service = await import('../../../../src/main/features/recall/candidate-service');
    const cards = await import('../../../../src/main/features/kstar/evolution-card');
    const model = vi.fn(async () => JSON.stringify(ruleProposal(f.review.id, f.episode.id)));
    await evaluator.evaluateKstarEvolution(UID, f.requirement.id, { runModel: model, trigger: 'manual' });
    const candidate = (await service.listRecallCandidates(UID))
      .find(row => row.kstarProvenance?.draftPendingReviewConfirmation === true)!;
    await service.rejectRecallCandidate(UID, candidate.id, 'Not useful.');
    expect(await reviews.readKstarReview(UID, f.episode.id))
      .toMatchObject({ reviewStatus: 'skipped', reviewState: 'unknown' });
    const settled = await cards.readEvolutionCard(UID, f.card.id);
    expect(settled?.status).toBe('no_change');
    expect(settled?.evaluatedFingerprint).toBe(settled?.fingerprint);
    await evaluator.evaluateKstarEvolution(UID, f.requirement.id, { runModel: model, trigger: 'manual' });
    expect(model).toHaveBeenCalledTimes(1);
  });

  it('leaves content pending confirmation and recovers its actual candidate before another model call', async () => {
    const f = await seedKstarFormation(); const runModel = vi.fn(async () => JSON.stringify(ruleProposal(f.review.id, f.episode.id)));
    const result = await evolve(f, runModel); expect(result.status).toBe('awaiting_confirmation');
    const service = await import('../../../../src/main/features/recall/candidate-service');
    const candidate = await service.readRecallCandidate(UID, result.candidateId!);
    expect(candidate.status).toBe('pending_review'); expect(candidate.crystallizationGate?.level).toBe('confirm');
    expect((await evolve(f, runModel)).candidateId).toBe(candidate.id); expect(runModel).toHaveBeenCalledTimes(1);
    const ontology = await import('../../../../src/main/features/cognition/ontology/service');
    expect(ontology.readOntologyDocument(UID).records['rule-kstar-verify']).toBeUndefined();
    await expect(service.confirmRecallOntologyCandidate(UID, candidate.id, { actor: 'system', kstar: { cardId: f.card.id,
      requirementId: f.requirement.id, attempt: 1, commandId: candidate.ontologyFormation!.commandId } })).rejects.toThrow(/confirmation|automatic|draft/i);
  });
  it.each(['missing grant', 'rejected review', 'fabricated card', 'fabricated review', 'no model authorization'])('holds before model with %s', async kind => {
    const f = await seedKstarFormation({ grant: kind !== 'missing grant' });
    if (kind === 'rejected review') await (await import('../../../../src/main/features/kstar/review-service')).saveKstarReviewRecord(UID, { ...f.review, reviewStatus: 'rejected' });
    if (kind === 'fabricated card') f.card = { ...f.card, requirementId: 'forged', fingerprint: 'a'.repeat(64) };
    if (kind === 'fabricated review') f.review = { ...f.review, lesson: 'Forged lesson without persisted review change.' };
    const runModel = vi.fn(async () => JSON.stringify(ruleProposal(f.review.id, f.episode.id)));
    expect((await evolve(f, kind === 'no model authorization' ? undefined : runModel)).status).toBe('blocked'); expect(runModel).not.toHaveBeenCalled();
  });
  it.each(['grant', 'review', 'source'])('rechecks %s after externally authorized model work', async kind => {
    const f = await seedKstarFormation();
    const result = await evolve(f, async () => {
      if (kind === 'grant') await (await import('../../../../src/main/features/recall/capture-settings')).updateRecallCaptureSettings(UID, { kstarDraftsEnabled: false });
      if (kind === 'review') await (await import('../../../../src/main/features/kstar/review-service')).saveKstarReviewRecord(UID, { ...f.review, lesson: 'Edited during model work.' });
      if (kind === 'source') await (await import('../../../../src/main/features/recall/source-control')).pauseCognitionSource(UID, f.source);
      return JSON.stringify(ruleProposal(f.review.id, f.episode.id));
    });
    expect(result.status).toBe('blocked');
    expect(await (await import('../../../../src/main/features/recall/candidate-service')).listRecallCandidates(UID)).toEqual([]);
  });
  it.each(['direct', 'executor'] as const)('cancels after awaited source recapture before candidate admission (%s)', async caller => {
    const f = await seedKstarFormation();
    const controller = new AbortController();
    const provenance = await import('../../../../src/main/features/recall/kstar-formation-provenance');
    const capture = provenance.captureKstarFormationSource;
    vi.spyOn(provenance, 'captureKstarFormationSource').mockImplementationOnce(capture).mockImplementationOnce(async (...args) => {
      const snapshot = await capture(...args);
      controller.abort();
      return snapshot;
    });
    const submission = await import('../../../../src/main/features/cognition/candidate-submission');
    const admit = vi.spyOn(submission, 'submitCognitionCandidate');
    const model = vi.fn(async () => JSON.stringify(ruleProposal(f.review.id, f.episode.id)));
    if (caller === 'direct') expect(await evolve(f, model, controller.signal)).toMatchObject({ reason: 'cancelled' });
    else {
      const result = await (await import('../../../../src/main/features/kstar/evolution-evaluate')).runKstarEvolutionForRequirement(UID,
        f.requirement.id, { runModel: model, signal: controller.signal });
      expect(result).toMatchObject({ status: 'failed', checkpoint: { state: 'cancelled' } });
      expect(result?.attempts.at(-1)).toMatchObject({ outcome: 'cancelled', reasons: ['cancelled'] });
      expect(result?.evaluatedFingerprint).toBeUndefined();
    }
    expect(model).toHaveBeenCalledTimes(1);
    expect(admit).not.toHaveBeenCalled();
    expect(await (await import('../../../../src/main/features/recall/candidate-service')).listRecallCandidates(UID)).toEqual([]);
  });

  it.each(['record lock', 'unified commit'] as const)('cancels at the candidate storage boundary after admission (%s)', async boundary => {
    const f = await seedKstarFormation();
    const controller = new AbortController();
    let reached = false;
    if (boundary === 'record lock') {
      const store = await import('../../../../src/main/features/recall/store');
      const original = store.updateRecallJsonRecord;
      vi.spyOn(store, 'updateRecallJsonRecord').mockImplementation(async (...args) => {
        if (args[1] !== 'candidates' || reached) return original(...args);
        reached = true;
        const { recallJsonRecordPath } = await import('../../../../src/main/features/recall/paths');
        const { fileEditLock } = await import('../../../../src/main/util/locks');
        let release!: () => void;
        let entered!: () => void;
        const held = new Promise<void>(resolve => { entered = resolve; });
        const unblock = new Promise<void>(resolve => { release = resolve; });
        const blocker = fileEditLock(recallJsonRecordPath(UID, 'candidates', args[2])).runExclusive(async () => { entered(); await unblock; });
        await held;
        const pending = original(...args);
        controller.abort(); release();
        await blocker;
        return pending;
      });
    } else {
      const store = await import('../../../../src/main/features/cognition_kernel/store');
      const original = store.editCognitionCompatibility;
      vi.spyOn(store, 'editCognitionCompatibility').mockImplementation(async (...args) => {
        reached = true;
        controller.abort();
        return original(...args);
      });
    }
    const result = await evolve(f, async () => JSON.stringify(ruleProposal(f.review.id, f.episode.id)), controller.signal);
    expect(reached).toBe(true);
    expect(result).toMatchObject({ status: 'failed', reason: 'cancelled' });
    expect(await (await import('../../../../src/main/features/recall/candidate-service')).listRecallCandidates(UID)).toEqual([]);
  });

  it('preserves requirement workspace in context and candidate scope', async () => {
    const f = await seedKstarFormation({ workspaceId: 'space-evolution' });
    const ontology = await import('../../../../src/main/features/cognition/ontology/service');
    await ontology.commitOntologyCommand(UID, { commandId: 'foreign-module', expectedRevision: 1, actions: [{ intent: 'create', recordId: 'mod-foreign', sourceLabel: 'Synthetic foreign scope fixture',
      record: { kind: 'module', name: 'Foreign', description: 'Synthetic foreign module', scope: { kind: 'workspace', id: 'space-other' }, access: 'task' } }] });
    const result = await evolve(f, async input => {
      const context = JSON.parse(input.message).ontology;
      expect(context.records.some((r: any) => r.id === MODULE_ID)).toBe(true);
      expect(context.records.some((r: any) => r.id === 'mod-foreign')).toBe(false);
      return JSON.stringify(ruleProposal(f.review.id, f.episode.id));
    });
    expect(result.status).toBe('awaiting_confirmation');
    const candidate = await (await import('../../../../src/main/features/recall/candidate-service')).readRecallCandidate(UID, result.candidateId!);
    expect(candidate.scopePolicy).toEqual({ workspaceIds: ['space-evolution'] }); expect(candidate.spaceId).toBe('space-evolution');
  });
  it('preserves the authoritative conversation project in context and scope policy', async () => {
    const f = await seedKstarFormation({ projectId: 'project-evolution' });
    const result = await evolve(f, async input => {
      expect(JSON.parse(input.message).ontology.records.some((row: any) => row.id === MODULE_ID)).toBe(true);
      return JSON.stringify(ruleProposal(f.review.id, f.episode.id));
    });
    expect(result.status).toBe('awaiting_confirmation');
    const candidate = await (await import('../../../../src/main/features/recall/candidate-service')).readRecallCandidate(UID, result.candidateId!);
    expect(candidate.scopePolicy).toEqual({ projectIds: ['project-evolution'] });
  });
  it('holds unrepresentable project/workspace source intersections before model dispatch', async () => {
    const f = await seedKstarFormation({ workspaceId: 'space-evolution', projectId: 'project-evolution' });
    const model = vi.fn(async () => JSON.stringify({ skip: true }));
    const result = await evolve(f, model); expect(result.status).toBe('blocked'); expect(model).not.toHaveBeenCalled();
  });
  it('blocks an ontology plan that broadens workspace source scope', async () => {
    const f = await seedKstarFormation({ workspaceId: 'space-evolution' });
    const result = await evolve(f, async () => JSON.stringify({ ...ruleProposal(f.review.id, f.episode.id), actions: [{ intent: 'create', recordId: 'mod-wide', sourceLabel: 'Synthetic broad scope proposal',
      record: { kind: 'module', name: 'Wide', description: 'Synthetic wide module', scope: { kind: 'personal' }, access: 'task' } }], refs: [] }));
    expect(result.status).toBe('blocked'); expect(result.reason).toMatch(/scope/);
  });
  it('writes nothing when the fake model declines', async () => {
    const f = await seedKstarFormation(); expect((await evolve(f, async () => JSON.stringify({ skip: true }))).status).toBe('skipped');
  });
});
