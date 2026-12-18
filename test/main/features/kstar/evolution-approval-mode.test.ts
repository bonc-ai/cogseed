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

describe('manual-only approval split (background auto-evolution retired)', () => {
  it('routes all triggers to manual confirmation (Decision 3)', async () => {
    const { evolutionApprovalMode } = await import('../../../../src/main/features/kstar/evolution-approval');
    expect(evolutionApprovalMode('nightly_catchup')).toBe('manual');
    expect(evolutionApprovalMode('manual')).toBe('manual');
    expect(evolutionApprovalMode(undefined)).toBe('manual');
    expect(evolutionApprovalMode('review_confirmed')).toBe('manual');
    expect(evolutionApprovalMode('requirement_closed')).toBe('manual');
    expect(evolutionApprovalMode('requirement_abandoned')).toBe('manual');
  });

  it('stages a task-time ONTOLOGY.md change for user confirmation without mutating active rules', async () => {
    const f = await seedKstarFormation({ formalGroupSource: true });
    const store = await import('../../../../src/main/features/cognition/ontology-md/store');
    await store.createOntologyMd(UID, { id: 'private-auto', title: 'Private auto', access: 'owner_only' });
    const evaluator = await import('../../../../src/main/features/kstar/evolution-evaluate');
    const model = vi.fn(async () => JSON.stringify({
      ontologyId: 'private-auto',
      summary: 'Verify deliverable before finishing.',
      evidence: [`kstar-review:${f.review.id}`],
      mutation: { kind: 'upsertRule', title: 'Verify delivery', body: 'Always verify the delivery.' },
    }));
    const card = await evaluator.evaluateKstarEvolution(UID, f.requirement.id, { runModel: model, trigger: 'requirement_closed' });
    expect(card?.status).toBe('awaiting_confirmation');
    expect(card?.approvalMode).toBe('manual');
    expect(card?.targets).toMatchObject([{ kind: 'ontology', status: 'awaiting_confirmation', autoApply: false }]);
    expect(store.readOntologyMd(UID, 'private-auto')?.parsed.rules).toEqual([]);
  });

  it('stages a pending review draft manually even when the nightly draft toggle is off', async () => {
    const f = await seedKstarFormation({ formalGroupSource: true });
    const store = await import('../../../../src/main/features/cognition/ontology-md/store');
    await store.createOntologyMd(UID, { id: 'private-draft', title: 'Private draft', access: 'owner_only' });
    const reviews = await import('../../../../src/main/features/kstar/review-service');
    await reviews.saveKstarReviewRecord(UID, {
      ...f.review, reviewState: 'inferred', reviewStatus: 'pending', confirmedAt: undefined,
    } as Parameters<typeof reviews.saveKstarReviewRecord>[1], f.episode.evidenceRefs);
    const settings = await import('../../../../src/main/features/recall/capture-settings');
    await settings.updateRecallCaptureSettings(UID, { kstarDraftsEnabled: false });
    const evaluator = await import('../../../../src/main/features/kstar/evolution-evaluate');
    const model = vi.fn(async () => JSON.stringify({
      ontologyId: 'private-draft',
      summary: 'Verify deliverable before finishing.',
      evidence: [`kstar-review:${f.review.id}`],
      mutation: { kind: 'upsertRule', title: 'Verify delivery', body: 'Always verify the delivery.' },
    }));
    const card = await evaluator.evaluateKstarEvolution(UID, f.requirement.id, { runModel: model, trigger: 'requirement_closed' });
    expect(card?.status).toBe('awaiting_confirmation');
    expect(card?.targets).toMatchObject([{ kind: 'ontology', status: 'awaiting_confirmation', autoApply: false }]);
    expect(store.readOntologyMd(UID, 'private-draft')?.parsed.rules).toEqual([]);
    expect(await reviews.readKstarReview(UID, f.episode.id)).toMatchObject({ reviewStatus: 'pending' });
  });

  it('stages a nightly ontology outcome for manual confirmation', async () => {
    const f = await seedKstarFormation({ formalGroupSource: true });
    const store = await import('../../../../src/main/features/cognition/ontology-md/store');
    await store.createOntologyMd(UID, { id: 'private-nightly', title: 'Private nightly', access: 'owner_only' });
    const evaluator = await import('../../../../src/main/features/kstar/evolution-evaluate');
    const model = vi.fn(async () => JSON.stringify({
      ontologyId: 'private-nightly',
      summary: 'Nightly verification rule.',
      evidence: [`kstar-review:${f.review.id}`],
      mutation: { kind: 'upsertRule', title: 'Nightly rule', body: 'Check outputs during nightly review.' },
    }));
    const card = await evaluator.evaluateKstarEvolution(UID, f.requirement.id, { runModel: model, trigger: 'nightly_catchup' });
    expect(card?.status).toBe('awaiting_confirmation');
    expect(card?.approvalMode).toBe('manual');
    expect(card?.targets).toMatchObject([{ kind: 'ontology', status: 'awaiting_confirmation', autoApply: false }]);
    expect(store.readOntologyMd(UID, 'private-nightly')?.parsed.rules).toEqual([]);
  });
});
