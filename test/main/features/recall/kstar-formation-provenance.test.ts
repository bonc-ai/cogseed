import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { UID, seedKstarFormation as seedFormation, formationInput } from '../../../helpers/kstar-formation-fixture';
const seedKstarFormation = (options?: Parameters<typeof seedFormation>[0]) => seedFormation({ ...options, formalGroupSource: true });
let tmp: string, previous: string | undefined;
beforeEach(() => { vi.resetModules(); tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kstar-proof-')); previous = process.env.COGSEED_WORKSPACE_ROOT; process.env.COGSEED_WORKSPACE_ROOT = tmp; });
afterEach(async () => { await (await import('../../../helpers/drain-main-runtime')).drainMainRuntimeForTest(UID); if (previous === undefined) delete process.env.COGSEED_WORKSPACE_ROOT; else process.env.COGSEED_WORKSPACE_ROOT = previous; fs.rmSync(tmp, { recursive: true, force: true }); });
const submit = async (input: any) => (await import('../../../../src/main/features/cognition/candidate-submission')).submitCognitionCandidate(UID, input);
describe('persisted KSTAR new-write proof', () => {
  it('rejects an ID-only legacy proof for new writes even when all old memberships exist', async () => {
    const f = await seedKstarFormation({ grant: false });
    const api = await import('../../../../src/main/features/recall/kstar-formation-provenance');
    await expect(api.verifyKstarFormationCandidate(UID, { proposalTarget: 'ontology', ontologyFormation: {} as any,
      kstarProvenance: { schemaVersion: 1, cardId: f.card.id, requirementId: f.requirement.id,
        episodeIds: [f.episode.id], reviewIds: [f.review.id], attempt: 1, target: 'ontology', createdAt: f.card.createdAt } } as any,
      { newWrite: true })).rejects.toThrow(/revision|grant|legacy/i);
  });
  it('submits and saves a draft using real persisted sources, keeping revision separate from grant', async () => {
    const f = await seedKstarFormation(); const input = await formationInput(f); const candidate = await submit(input);
    expect(candidate.status).toBe('pending_review'); expect(candidate.crystallizationGate?.level).toBe('confirm');
    expect(candidate.kstarProvenance).toEqual(input.kstarProvenance);
    expect(input.kstarProvenance?.sourceRevision).toMatch(/^[a-f0-9]{64}$/);
    expect(input.kstarProvenance?.grantEpoch).not.toBe(input.kstarProvenance?.sourceRevision);
    const service = await import('../../../../src/main/features/recall/candidate-service');
    expect((await service.readRecallCandidate(UID, candidate.id)).kstarProvenance).toEqual(input.kstarProvenance);
  });
  it('reads and recovers the original legacy proof without adding optional fields, but denies a new write', async () => {
    const f = await seedKstarFormation(); const input = await formationInput(f);
    const legacy = { schemaVersion: 1 as const, cardId: f.card.id, requirementId: f.requirement.id, episodeIds: [f.episode.id], reviewIds: [f.review.id], attempt: 1, target: 'ontology' as const, createdAt: f.card.createdAt };
    const api = await import('../../../../src/main/features/recall/kstar-formation-provenance');
    expect(JSON.stringify(api.normalizeKstarFormationProvenance(legacy))).toBe(JSON.stringify(legacy));
    const candidate = await submit(input);
    const store = await import('../../../../src/main/features/recall/store');
    await store.updateRecallJsonRecord(UID, 'candidates', candidate.id, current => ({ ...current!, status: 'integrated', kstarProvenance: legacy,
      ontologyHandoff: { status: 'integrated', commandId: candidate.ontologyFormation!.commandId, moduleIds: ['mod-evolution'],
        recordIds: ['rule-kstar-verify'], ontologyRevision: 2, committedAt: f.card.createdAt } }));
    const settings = await import('../../../../src/main/features/recall/capture-settings'); await settings.updateRecallCaptureSettings(UID, { kstarDraftsEnabled: false });
    const saved = await (await import('../../../../src/main/features/recall/candidate-service')).readRecallCandidate(UID, candidate.id);
    expect(JSON.stringify(saved.kstarProvenance)).toBe(JSON.stringify(legacy));
    expect(await api.verifyKstarFormationCandidate(UID, saved, { committed: true })).toEqual(legacy);
    await expect(api.verifyKstarFormationCandidate(UID, { ...input, kstarProvenance: legacy }, { newWrite: true })).rejects.toThrow(/revision|grant|legacy/i);
  });
  it.each(['missing requirement', 'foreign requirement owner', 'foreign episode requirement', 'wrong task membership', 'wrong projection task', 'rejected review', 'edited review', 'wrong review episode', 'pending review', 'paused episode', 'edited message', 'forged evidence', 'forged evidence version', 'missing projection membership', 'paused message', 'paused parent', 'deleted message', 'revoked grant', 'rotated grant', 'wrong attempt', 'wrong fingerprint'])('rejects %s at the real bottom writer despite caller admission', async kind => {
    const f = await seedKstarFormation(); const input = await formationInput(f);
    const { kstarRecordPath } = await import('../../../../src/main/features/kstar/paths');
    const mutate = (collection: string, id: string, edit: (row: any) => void) => { const file = kstarRecordPath(UID, collection, id); const row = JSON.parse(fs.readFileSync(file, 'utf8')); edit(row); fs.writeFileSync(file, JSON.stringify(row)); };
    const controls = await import('../../../../src/main/features/recall/source-control');
    if (kind === 'missing requirement') fs.unlinkSync(kstarRecordPath(UID, 'requirements', f.requirement.id));
    if (kind === 'foreign requirement owner') mutate('requirements', f.requirement.id, r => { r.ownerId = 'foreign'; });
    if (kind === 'foreign episode requirement') mutate('episodes', f.episode.id, r => { r.requirementId = 'foreign'; });
    if (kind === 'wrong task membership') mutate('tasks', f.task.id, r => { r.requirementIds = []; });
    if (kind === 'wrong projection task') { const { recallJsonRecordPath } = await import('../../../../src/main/features/recall/paths'); const file = recallJsonRecordPath(UID, 'projections', 'proj-evolution'); const row = JSON.parse(fs.readFileSync(file, 'utf8')); row.taskRunId = 'foreign'; fs.writeFileSync(file, JSON.stringify(row)); }
    if (kind === 'rejected review') mutate('reviews', f.review.id, r => { r.reviewStatus = 'rejected'; });
    if (kind === 'wrong review episode') mutate('reviews', f.review.id, r => { r.episodeId = 'foreign'; });
    if (kind === 'pending review') mutate('reviews', f.review.id, r => { r.reviewStatus = 'pending'; });
    if (kind === 'paused episode') await controls.pauseCognitionSource(UID, { kind: 'execution_evaluation', subtype: 'execution', id: f.episode.id });
    if (kind === 'edited message') { const text = fs.readFileSync(f.layout.messageFile, 'utf8'); fs.writeFileSync(f.layout.messageFile, text.replace('Deliver a report', 'Forged new report')); }
    if (kind === 'forged evidence version') input.evidenceRefs = [{ ...f.source, sourceVersion: 'sha256:' + 'a'.repeat(64) }];
    if (kind === 'forged evidence') input.evidenceRefs = [{ kind: 'conversation', id: 'forged-conversation' }];
    if (kind === 'missing projection membership') mutate('requirements', f.requirement.id, r => { r.projectionIds = []; });
    if (kind === 'edited review') mutate('reviews', f.review.id, r => { r.lesson = 'Changed without changing timestamp'; });
    if (kind === 'paused message') await controls.pauseCognitionSource(UID, f.source);
    if (kind === 'paused parent') await controls.pauseCognitionSource(UID, { kind: 'conversation', subtype: 'session', id: f.conversation.conversation_id });
    if (kind === 'deleted message') fs.writeFileSync(f.layout.messageFile, '');
    if (kind === 'revoked grant' || kind === 'rotated grant') { const settings = await import('../../../../src/main/features/recall/capture-settings'); await settings.updateRecallCaptureSettings(UID, { kstarDraftsEnabled: false }); if (kind === 'rotated grant') await settings.updateRecallCaptureSettings(UID, { kstarDraftsEnabled: true }); }
    if (kind === 'wrong attempt') input.kstarProvenance!.attempt = 9;
    if (kind === 'wrong fingerprint') input.kstarProvenance!.cardFingerprint = 'a'.repeat(64);
    const service = await import('../../../../src/main/features/recall/candidate-service');
    await expect(service.saveRecallCandidate(UID, { ...input, crystallizationGate: { level: 'auto', reason: 'forged', domain: 'cognition', decidedAt: f.card.createdAt }, admittedKstarCrystallization: { episodeId: f.episode.id, admittedAt: f.card.createdAt } })).rejects.toThrow();
    expect(await service.listRecallCandidates(UID)).toEqual([]);
  });
  it('recovers same proposal without overwriting user edits and rejects changed payload', async () => {
    const f = await seedKstarFormation(); const input = await formationInput(f); const first = await submit(input);
    const service = await import('../../../../src/main/features/recall/candidate-service');
    await service.updateRecallCandidate(UID, first.id, { ...input, suggestedType: 'cognition', judgment: 'User edited the verification discipline.', sourceRefs: first.sourceRefs, evidenceRefs: first.evidenceRefs });
    const again = await submit(input); expect(again.id).toBe(first.id); expect(again.judgment).toBe('User edited the verification discipline.');
    await expect(submit({ ...input, judgment: 'Changed model body' })).rejects.toThrow(/payload|conflict/i);
    expect((await service.findCaptureCandidateReceipt(UID, input.captureKey!))?.id).toBe(first.id);
  });
  it('replays a dedup receipt after response loss and requires the independent persisted receipt', async () => {
    const f = await seedKstarFormation(); const input = await formationInput(f); const first = await submit(input);
    // A new persisted card/source identity produces the same semantic proposal.
    const requirements = await import('../../../../src/main/features/kstar/requirement-store');
    await requirements.replaceKstarRequirement(UID, { ...f.requirement, title: 'Revised durable source title' });
    const secondInput = await formationInput(f); expect(secondInput.captureKey).not.toBe(input.captureKey);
    const second = await submit(secondInput); expect(second.id).toBe(first.id);
    const service = await import('../../../../src/main/features/recall/candidate-service');
    expect((await service.findCaptureCandidateReceipt(UID, secondInput.captureKey!))?.id).toBe(first.id);
    const { recallJsonRecordPath } = await import('../../../../src/main/features/recall/paths');
    const receiptPath = recallJsonRecordPath(UID, 'capture-candidate-receipts', service.candidateIdForCaptureKey(secondInput.captureKey!));
    const originalReceipt = fs.readFileSync(receiptPath);
    await service.updateRecallCandidate(UID, first.id, { ...secondInput, suggestedType: 'cognition', judgment: 'User edit after the merge.' });
    const replay = await submit(secondInput); expect(replay.id).toBe(first.id); expect(replay.judgment).toBe('User edit after the merge.');
    fs.unlinkSync(receiptPath);
    await expect(submit(secondInput)).rejects.toThrow(/original source payload conflict/);
    expect(fs.existsSync(receiptPath)).toBe(false);
    fs.writeFileSync(receiptPath, originalReceipt);
    expect(await service.listRecallCandidates(UID)).toHaveLength(1);
  });
  it('retains purged candidate identity without restoring its erased proof on replay', async () => {
    const f = await seedKstarFormation(); const input = await formationInput(f); const first = await submit(input);
    const store = await import('../../../../src/main/features/recall/store');
    const assets = await import('../../../../src/main/features/recall/asset-service');
    const { seedStoredAbilityAsset } = await import('../../../helpers/stored-ability-asset');
    const now = new Date().toISOString(), assetId = 'asset-synthetic-historical';
    // Historical compatibility data, explicitly confined to this temporary workspace.
    await seedStoredAbilityAsset(UID, { schemaVersion: 2, ownerId: UID, id: assetId, candidateId: first.id, sourceCandidateIds: [first.id],
      type: 'rule', title: 'Synthetic historical verification rule', statement: first.judgment, evidenceRefs: first.evidenceRefs,
      scope: 'report', status: 'active', lifecycleStatus: 'user_confirmed_unverified', maturity: 'seed', version: '1', createdAt: now, updatedAt: now });
    await store.updateRecallJsonRecord(UID, 'candidates', first.id, current => ({ ...current!, proposalTarget: undefined, ontologyFormation: undefined,
      kstarProvenance: undefined, status: 'confirmed', promotedAssetId: assetId }));
    await assets.purgeAbilityAsset(UID, assetId, { actor: 'user', reason: 'Synthetic user purge' });
    await (await import('../../../../src/main/features/kstar/requirement-store')).replaceKstarRequirement(UID, { ...f.requirement, title: 'New source revision after purge' });
    const next = await formationInput(f); const result = await submit(next);
    expect(result.id).toBe(first.id); expect(result.contentPurgedAt).toEqual(expect.any(String)); expect(result.judgment).toBe('');
    const service = await import('../../../../src/main/features/recall/candidate-service');
    expect((await service.findCaptureCandidateReceipt(UID, next.captureKey!))?.id).toBe(first.id);
    await expect(submit(next)).rejects.toThrow(/paired source contract conflict/);
    expect(await service.listRecallCandidates(UID)).toHaveLength(1);
    expect((await service.readRecallCandidate(UID, first.id)).judgment).toBe('');
    await expect(submit({ ...next, judgment: 'A different payload under the same suppressed identity.' })).rejects.toThrow(/payload|conflict/);
  });
  it('validates ontology source scope from actions even when a caller forges the preview', async () => {
    const f = await seedKstarFormation({ workspaceId: 'space-evolution' }); const input = await formationInput(f);
    const formation = await import('../../../../src/main/features/recall/ontology-formation');
    const broad = formation.parseOntologyFormationProposal(formation.readOntologyFormationDocument(UID), input.ontologyFormation!.candidateId, {
      reason: 'Synthetic scope forgery probe', evidence: ['synthetic'], identityEvidence: [], refs: [],
      actions: [{ intent: 'create', recordId: 'mod-wide', sourceLabel: 'synthetic', record: { kind: 'module', name: 'Wide', description: 'Synthetic wide module',
        scope: { kind: 'personal' }, access: 'task' } }],
    }, input.judgment, undefined, 'ontology')!;
    expect(broad.blockedReasons).toEqual([]);
    input.ontologyFormation = { ...broad, previewChanges: [], requiresTReview: false };
    await expect((await import('../../../../src/main/features/recall/candidate-service')).saveRecallCandidate(UID, input)).rejects.toThrow(/scope/);
  });
  it('keeps source revision stable across grant rotation while changing the independent epoch', async () => {
    const f = await seedKstarFormation(); const first = await formationInput(f);
    const settings = await import('../../../../src/main/features/recall/capture-settings');
    await settings.updateRecallCaptureSettings(UID, { kstarDraftsEnabled: false });
    await settings.updateRecallCaptureSettings(UID, { kstarDraftsEnabled: true });
    const next = await formationInput(f);
    expect(next.kstarProvenance!.sourceRevision).toBe(first.kstarProvenance!.sourceRevision);
    expect(next.kstarProvenance!.grantEpoch).not.toBe(first.kstarProvenance!.grantEpoch);
    expect(next.captureKey).toBe(first.captureKey);
  });
  it('rechecks a revoked grant inside the final owning locks after preliminary validation', async () => {
    const f = await seedKstarFormation(); const input = await formationInput(f);
    const settings = await import('../../../../src/main/features/recall/capture-settings');
    const store = await import('../../../../src/main/features/recall/store');
    const locks = await import('../../../../src/main/util/locks');
    const { userCognitionDir } = await import('../../../../src/main/paths');
    let held!: () => void, release!: () => void;
    const acquired = new Promise<void>(resolve => { held = resolve; });
    const ready = new Promise<void>(resolve => { release = resolve; });
    const owner = settings.withRecallAutoApprovalLock(UID, async () => {
      held(); await ready;
      // Synthetic setting mutation inside the existing owning grant lock.
      await store.updateRecallJsonRecord(UID, 'capture-settings', 'settings', row => ({ ...row!, kstarDraftsEnabled: false }));
    });
    await acquired;
    const service = await import('../../../../src/main/features/recall/candidate-service');
    const pending = service.saveRecallCandidate(UID, input).then(
      candidate => ({ candidate }),
      (error: unknown) => ({ error }),
    );
    try { await expect.poll(() => locks.fileEditLock(path.join(userCognitionDir(UID), 'cognition-transition')).isLocked()).toBe(true); }
    finally { release(); }
    await owner;
    expect(await pending).toEqual({ error: expect.objectContaining({ message: expect.stringMatching(/grant/i) }) });
    expect(await service.listRecallCandidates(UID)).toEqual([]);
  });
  it('rejects proofless KSTAR markers and mixed formation origins at bottom save', async () => {
    const f = await seedKstarFormation(); const input = await formationInput(f); const service = await import('../../../../src/main/features/recall/candidate-service');
    await expect(service.saveRecallCandidate(UID, { ...input, kstarProvenance: undefined, admittedKstarCrystallization: { episodeId: f.episode.id, admittedAt: f.card.createdAt } })).rejects.toThrow();
    await expect(service.saveRecallCandidate(UID, { ...input, humanInstructionProvenance: {} as any })).rejects.toThrow();
  });
});
