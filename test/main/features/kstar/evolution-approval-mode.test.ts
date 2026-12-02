import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { UID, seedKstarFormation, ruleProposal } from '../../../helpers/kstar-formation-fixture';

let root: string;
let previous: string | undefined;
beforeEach(() => {
  vi.resetModules();
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'kstar-approval-'));
  previous = process.env.COGSEED_WORKSPACE_ROOT;
  process.env.COGSEED_WORKSPACE_ROOT = root;
});
afterEach(async () => {
  vi.restoreAllMocks();
  await (await import('../../../helpers/drain-main-runtime')).drainMainRuntimeForTest(UID);
  if (previous === undefined) delete process.env.COGSEED_WORKSPACE_ROOT;
  else process.env.COGSEED_WORKSPACE_ROOT = previous;
  fs.rmSync(root, { recursive: true, force: true });
});

describe('event-driven approval split', () => {
  it('commits task-time and nightly work automatically; console and unknown stay manual', async () => {
    const { evolutionApprovalMode } = await import('../../../../src/main/features/kstar/evolution-approval');
    expect(evolutionApprovalMode('nightly_catchup')).toBe('auto');
    expect(evolutionApprovalMode('manual')).toBe('manual');
    expect(evolutionApprovalMode(undefined)).toBe('manual');
    expect(evolutionApprovalMode('review_confirmed')).toBe('auto');
    expect(evolutionApprovalMode('requirement_closed')).toBe('auto');
    expect(evolutionApprovalMode('requirement_abandoned')).toBe('auto');
  });

  it('commits a task-time ontology change without a pending confirmation card', async () => {
    const f = await seedKstarFormation();
    const evaluator = await import('../../../../src/main/features/kstar/evolution-evaluate');
    const service = await import('../../../../src/main/features/recall/candidate-service');
    const ontology = await import('../../../../src/main/features/cognition/ontology/service');
    const model = vi.fn(async () => JSON.stringify(ruleProposal(f.review.id, f.episode.id)));
    const card = await evaluator.evaluateKstarEvolution(UID, f.requirement.id, { runModel: model, trigger: 'requirement_closed' });
    expect(card?.status).toBe('applied');
    expect(card?.approvalMode).toBe('auto');
    expect(card?.targets).toMatchObject([{ kind: 'ontology', status: 'applied', autoApply: true }]);
    expect(ontology.readOntologyDocument(UID).records['rule-kstar-verify']).toBeDefined();
    expect((await service.listRecallCandidates(UID)).filter(row => row.kstarProvenance)).toHaveLength(1);
    expect((await service.listRecallCandidates(UID)).find(row => row.kstarProvenance)?.status).toBe('integrated');
  });

  it('commits a pending review draft even when the nightly draft toggle is off', async () => {
    const f = await seedKstarFormation();
    const reviews = await import('../../../../src/main/features/kstar/review-service');
    await reviews.saveKstarReviewRecord(UID, {
      ...f.review, reviewState: 'inferred', reviewStatus: 'pending', confirmedAt: undefined,
    } as Parameters<typeof reviews.saveKstarReviewRecord>[1], f.episode.evidenceRefs);
    const settings = await import('../../../../src/main/features/recall/capture-settings');
    await settings.updateRecallCaptureSettings(UID, { kstarDraftsEnabled: false });
    const evaluator = await import('../../../../src/main/features/kstar/evolution-evaluate');
    const ontology = await import('../../../../src/main/features/cognition/ontology/service');
    const model = vi.fn(async () => JSON.stringify(ruleProposal(f.review.id, f.episode.id)));
    const card = await evaluator.evaluateKstarEvolution(UID, f.requirement.id, { runModel: model, trigger: 'requirement_closed' });
    expect(card?.status).toBe('applied');
    expect(card?.targets).toMatchObject([{ kind: 'ontology', status: 'applied', autoApply: true }]);
    expect(ontology.readOntologyDocument(UID).records['rule-kstar-verify']).toBeDefined();
    expect(await reviews.readKstarReview(UID, f.episode.id)).toMatchObject({
      reviewStatus: 'confirmed', reviewState: 'confirmed', inferenceMethod: 'auto',
    });
  });

  it('auto-applies a structural ontology change and records its observation window', async () => {
    const f = await seedKstarFormation();
    const evaluator = await import('../../../../src/main/features/kstar/evolution-evaluate');
    const model = vi.fn(async () => JSON.stringify({
      reason: 'The review justifies one reusable verification type.',
      evidence: [`kstar-review:${f.review.id}`, `kstar-episode:${f.episode.id}`],
      actions: [{
        intent: 'create', recordId: 'def-kstar-structural', sourceLabel: 'Synthetic review',
        record: {
          kind: 'definition', moduleId: 'mod-evolution', name: '验证类型', description: '',
          definitionKind: 'type', subjectTypes: [], objectTypes: [], valueType: 'entity',
          cardinality: 'many', cardinalityAnchor: 'subject', access: 'task',
        },
      }],
      refs: [{ moduleId: 'mod-evolution', recordId: 'def-kstar-structural', versionPolicy: 'current' }],
      identityEvidence: [],
    }));
    const card = await evaluator.evaluateKstarEvolution(UID, f.requirement.id, { runModel: model, trigger: 'requirement_closed' });
    expect(card?.status).toBe('applied');
    const target = card?.targets[0];
    expect(target).toMatchObject({ kind: 'ontology', box: 'structural', status: 'applied' });
    if (!target || target.kind !== 'ontology') throw new Error('ontology target expected');
    expect(target.observation).toMatchObject({ status: 'watching', until: expect.any(String), commandId: expect.any(String) });
    expect(target.observation?.recordIds).toContain('def-kstar-structural');
  });

  it('applies a nightly ontology outcome automatically', async () => {
    const f = await seedKstarFormation();
    const evaluator = await import('../../../../src/main/features/kstar/evolution-evaluate');
    const ontology = await import('../../../../src/main/features/cognition/ontology/service');
    const model = vi.fn(async () => JSON.stringify(ruleProposal(f.review.id, f.episode.id)));
    const card = await evaluator.evaluateKstarEvolution(UID, f.requirement.id, { runModel: model, trigger: 'nightly_catchup' });
    expect(card?.status).toBe('applied');
    expect(card?.approvalMode).toBe('auto');
    expect(card?.targets).toMatchObject([{ kind: 'ontology', status: 'applied', autoApply: true }]);
    expect(ontology.readOntologyDocument(UID).records['rule-kstar-verify']).toBeDefined();
  });
});
