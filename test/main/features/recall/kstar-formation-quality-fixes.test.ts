import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createHash } from 'node:crypto';
import { UID, seedKstarFormation as seedFormation, formationInput } from '../../../helpers/kstar-formation-fixture';
import type { SaveRecallCandidateInput } from '../../../../src/main/features/recall/candidate-service';
const seedKstarFormation = (options?: Parameters<typeof seedFormation>[0]) => seedFormation({ ...options, formalGroupSource: true });
let tmp: string, previous: string | undefined;
beforeEach(() => { vi.resetModules(); tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kstar-quality-fix-')); previous = process.env.COGSEED_WORKSPACE_ROOT; process.env.COGSEED_WORKSPACE_ROOT = tmp; });
afterEach(async () => {
  vi.restoreAllMocks();
  await (await import('../../../helpers/drain-main-runtime')).drainMainRuntimeForTest(UID);
  if (previous === undefined) delete process.env.COGSEED_WORKSPACE_ROOT; else process.env.COGSEED_WORKSPACE_ROOT = previous;
  fs.rmSync(tmp, { recursive: true, force: true });
});
const submit = async (input: SaveRecallCandidateInput) => (await import('../../../../src/main/features/cognition/candidate-submission')).submitCognitionCandidate(UID, input);
const save = async (input: SaveRecallCandidateInput) => (await import('../../../../src/main/features/recall/candidate-service')).saveRecallCandidate(UID, input);
type Fixture = Awaited<ReturnType<typeof seedKstarFormation>>;
async function fileEvidence(f: Fixture, variant: string, owner: string) {
  const body = 'Synthetic mutable file evidence.', name = 'quality-evidence.md';
  let ref: any;
  if (variant === 'attachment') {
    const attachments = await import('../../../../src/main/features/chat_attachments');
    const dir = attachments.attachmentDirForCid(UID, f.conversation.conversation_id);
    fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(path.join(dir, name), body);
    const { rewriteJsonlRecords } = await import('../../../../src/main/storage');
    await rewriteJsonlRecords<any>(f.layout.messageFile, rows => rows.map(row => ({ ...row, attachments: [name] })));
    const { cognitionAttachmentSourceId } = await import('../../../../src/main/features/recall/source-identity');
    ref = { kind: 'artifact_file', subtype: 'artifact', taxonomyVersion: 2, scope: 'conversation',
      id: cognitionAttachmentSourceId(f.conversation.conversation_id, f.source.locator!.messageId, name),
      sourceVersion: 'sha256:' + createHash('sha256').update(body).digest('hex'),
      locator: { ...f.source.locator!, attachmentName: name } };
  } else {
    const contexts = await import('../../../../src/main/features/contexts');
    const dir = contexts.libraryRootAbsForUser(UID);
    fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(path.join(dir, name), body);
    const { cognitionContextFileSourceId } = await import('../../../../src/main/features/recall/source-catalog');
    ref = { kind: 'artifact_file', subtype: 'context_file', taxonomyVersion: 2, scope: 'personal',
      id: cognitionContextFileSourceId(name), sourceVersion: String(fs.statSync(path.join(dir, name)).mtimeMs / 1000) };
  }
  if (owner === 'episode') await (await import('../../../../src/main/features/kstar/episode-store')).replaceKstarJsonRecord(UID, 'episodes', { ...f.episode, evidenceRefs: [...f.episode.evidenceRefs, ref] });
  else if (owner === 'review') await (await import('../../../../src/main/features/kstar/review-service')).saveKstarReviewRecord(UID, { ...f.review, evidenceRefs: [...f.review.evidenceRefs, ref] });
  else await (await import('../../../../src/main/features/recall/store')).updateRecallJsonRecord(UID, 'projections', f.episode.projectionId!, row => ({ ...row!, sourceRefs: [...row!.sourceRefs, ref] }));
  return { name, ref };
}
async function unrelatedOntologyRevision() {
  const { editCognitionDocument } = await import('../../../../src/main/features/cognition_kernel/store');
  await editCognitionDocument(UID, (doc) => {
    doc.ontology ??= { schemaVersion: 1, ownerId: UID, revision: 0, records: {}, history: [], receipts: {} };
    doc.ontology.revision = Number(doc.ontology.revision ?? 0) + 1;
    doc.ontology.records['mod-quality-unrelated'] = {
      id: 'mod-quality-unrelated',
      kind: 'module',
      version: 1,
      status: 'active',
      access: 'task',
      createdAt: '2026-11-12T00:00:00.000Z',
      updatedAt: '2026-11-12T00:00:00.000Z',
      source: { kind: 'user', label: 'Synthetic unrelated edit' },
      name: 'Unrelated',
      description: 'Unrelated revision for receipt recovery.',
      scope: { kind: 'personal' },
    };
  });
}

describe('KSTAR file evidence fails closed without participating mutation owners', () => {
  it.each(['attachment', 'context'].flatMap(variant => ['episode', 'review', 'projection'].map(owner => ({ variant, owner }))))('holds $variant evidence in $owner before new draft capture or commit', async ({ variant, owner }) => {
    const f = await seedKstarFormation(), original = await formationInput(f);
    const { ref } = await fileEvidence(f, variant, owner);
    // These are resolvable real files, rather than forged or missing references.
    if (variant === 'attachment') expect((await (await import('../../../../src/main/features/recall/source-locator')).readLocatedSource(UID, ref)).state).toBe('available');
    else expect((await (await import('../../../../src/main/features/recall/source-catalog')).readCognitionSourceBaselines(UID, [ref], { readOnlyConversations: true })).size).toBe(1);
    await expect(formationInput(f)).rejects.toThrow(/file evidence.*participating.*owner/i);
    await expect(save(original)).rejects.toThrow(/file evidence.*participating.*owner/i);
    expect(await (await import('../../../../src/main/features/recall/candidate-service')).listRecallCandidates(UID)).toEqual([]);
  });
  it('retains historical committed proof reads after real attachment deletion and grant revocation', async () => {
    const f = await seedKstarFormation(), input = await formationInput(f), candidate = await save(input);
    const { name, ref } = await fileEvidence(f, 'attachment', 'review');
    await (await import('../../../../src/main/features/recall/store')).updateRecallJsonRecord(UID, 'candidates', candidate.id, row => ({ ...row!, status: 'integrated', evidenceRefs: [ref],
      ontologyHandoff: { status: 'integrated', commandId: candidate.ontologyFormation!.commandId, moduleIds: ['mod-evolution'],
        recordIds: ['rule-kstar-verify'], ontologyRevision: 2, committedAt: f.card.createdAt } }));
    expect((await import('../../../../src/main/features/chat_attachments')).deleteAttachment(UID, f.conversation.conversation_id, name).ok).toBe(true);
    await (await import('../../../../src/main/features/recall/capture-settings')).updateRecallCaptureSettings(UID, { kstarDraftsEnabled: false });
    const saved = await (await import('../../../../src/main/features/recall/candidate-service')).readRecallCandidate(UID, candidate.id);
    expect(await (await import('../../../../src/main/features/recall/kstar-formation-provenance')).verifyKstarFormationCandidate(UID, saved, { committed: true })).toEqual(input.kstarProvenance);
  });
});

it('holds a new formation draft when the legacy episode lacks its original task source', async () => {
  const legacy = await seedFormation();
  const input = await formationInput(legacy);
  expect(input.kstarProvenance?.sourceOrigin).toBeUndefined();
  await expect(save(input)).rejects.toThrow('task_review_source_origin_unavailable');
  expect(await (await import('../../../../src/main/features/recall/candidate-service')).listRecallCandidates(UID)).toEqual([]);
});

describe('KSTAR draft admission carries no model-fee authority', () => {
  it.each(['template', 'skill_method'].flatMap(type => [undefined, false].map(rawStatement => ({ type, rawStatement }))))('keeps long $type and replay model-free with rawStatement=$rawStatement', async ({ type, rawStatement }) => {
    const f = await seedKstarFormation(), original = await formationInput(f);
    const proof = await import('../../../../src/main/features/recall/kstar-formation-provenance');
    const source = await proof.captureKstarFormationSource(UID, { cardId: f.card.id, episodeId: f.episode.id, reviewId: f.review.id,
      target: 'skill', expectedAttempt: 1, expectedFingerprint: f.card.fingerprint });
    const body = '### Trigger\nUse this method for a report.\n### Input\nReview the supplied facts.\n### Steps\nWrite each section and check its evidence.\n### Output\nA complete report with explicit verification.\n### Validation\nConfirm the checks and retain the reusable structure.';
    expect(body.length).toBeGreaterThan(200);
    const input: SaveRecallCandidateInput = { ...original, proposalTarget: 'skill', ontologyFormation: undefined, suggestedType: type as 'template' | 'skill_method',
      judgment: body, value: body, kstarProvenance: source.provenance, captureKey: proof.kstarFormationCaptureKey(source.provenance), rawStatement };
    if (rawStatement === undefined) delete input.rawStatement;
    expect(Object.hasOwn(input, 'rawStatement')).toBe(rawStatement !== undefined);
    // Trap the existing rewrite boundary; never dispatch a real model in RED.
    const rewrite = vi.spyOn(await import('../../../../src/main/features/recall/asset-statement-rewrite'), 'suggestAbilityAssetStatement').mockRejectedValue(new Error('unauthorized model rewrite attempted'));
    const dispatcher = vi.spyOn(await import('../../../../src/main/model/core-agent/runner'), 'buildRunner').mockRejectedValue(new Error('unauthorized default dispatcher attempted'));
    const first = await submit(input), second = await save(input), third = await submit(input);
    expect(rewrite).not.toHaveBeenCalled(); expect(dispatcher).not.toHaveBeenCalled();
    expect(first.judgment).toBe(body); expect(second.judgment).toBe(body); expect(third.id).toBe(first.id); expect(second.id).toBe(first.id);
    expect(first.crystallizationGate?.level).toBe('confirm');
  });
});

describe('KSTAR exact receipt recovery versus fresh plan admission', () => {
  it.each(['submit', 'save'].flatMap(entry => [false, true].map(receiptLost => ({ entry, receiptLost }))))('requires the original receipt to replay a merged proposal through $entry (receipt lost=$receiptLost)', async ({ entry, receiptLost }) => {
    const f = await seedKstarFormation(), firstInput = await formationInput(f), first = await submit(firstInput);
    await (await import('../../../../src/main/features/kstar/requirement-store')).replaceKstarRequirement(UID, { ...f.requirement, title: 'Second durable proposal identity' });
    const input = await formationInput(f), merged = await submit(input);
    const service = await import('../../../../src/main/features/recall/candidate-service');
    expect(merged.id).toBe(first.id); expect(service.candidateIdForCaptureKey(input.captureKey!)).not.toBe(first.id);
    await service.updateRecallCandidate(UID, merged.id, { ...input, suggestedType: 'cognition', judgment: 'Explicit user edit retained during exact receipt recovery.' });
    const edited = await service.readRecallCandidate(UID, merged.id);
    await unrelatedOntologyRevision();
    const replay = entry === 'submit' ? submit : save;
    if (receiptLost) {
      const { recallJsonRecordPath } = await import('../../../../src/main/features/recall/paths');
      const receiptFile = recallJsonRecordPath(UID, 'capture-candidate-receipts', service.candidateIdForCaptureKey(input.captureKey!));
      fs.unlinkSync(receiptFile);
      await expect(replay(input)).rejects.toThrow(/original source payload conflict/);
      expect(fs.existsSync(receiptFile)).toBe(false);
      expect(await service.readRecallCandidate(UID, merged.id)).toEqual(edited);
    } else {
      const recovered = await replay(input);
      expect(recovered.id).toBe(first.id); expect(recovered.judgment).toBe(edited.judgment);
      expect(recovered.ontologyFormation).toEqual(edited.ontologyFormation);
      expect(recovered.ontologyFormation!.baselineRevision).toBeLessThan((await import('../../../../src/main/features/recall/ontology-formation')).readOntologyFormationDocument(UID).revision);
      expect((await service.findCaptureCandidateReceipt(UID, input.captureKey!))?.id).toBe(first.id);
    }
    expect(await service.listRecallCandidates(UID)).toHaveLength(1);
  });
  it.each(['submit', 'save'].flatMap(entry => ['workspace-to-personal', 'project-to-personal'].map(scopeKind => ({ entry, scopeKind }))))('refuses fresh broad actions ($scopeKind) through $entry despite fabricated replay markers', async ({ entry, scopeKind }) => {
    const f = await seedKstarFormation(scopeKind === 'workspace-to-personal' ? { workspaceId: 'space-evolution' } : { projectId: 'project-evolution' });
    const input = await formationInput(f);
    const { parseOntologyFormationProposal, readOntologyFormationDocument } = await import('../../../../src/main/features/recall/ontology-formation');
    const broad = parseOntologyFormationProposal(readOntologyFormationDocument(UID), input.ontologyFormation!.candidateId, {
      reason: 'Synthetic broad action probe', evidence: ['synthetic'], refs: [], identityEvidence: [],
      actions: [{ intent: 'create', recordId: 'mod-forged-general', sourceLabel: 'Synthetic forged preview',
        record: { kind: 'module', name: 'Broad', description: 'Scope forgery probe.', scope: { kind: 'personal' }, access: 'task' } }],
    }, input.judgment, undefined, 'ontology')!;
    input.ontologyFormation = { ...broad, previewChanges: [], requiresTReview: false, blockedReasons: [] };
    const forged = { ...input, replay: true, receiptVerified: true, kstarReplay: true };
    await expect(entry === 'submit' ? submit(forged) : save(forged)).rejects.toThrow(/scope|ontology changed|baseline/i);
    expect(await (await import('../../../../src/main/features/recall/candidate-service')).listRecallCandidates(UID)).toEqual([]);
  });
  it.each(['submit', 'save'].flatMap(entry => ['source changed', 'grant revoked', 'legacy proof', 'payload changed'].map(invalid => ({ entry, invalid }))))('refuses receipt recovery through $entry for $invalid after unrelated revision', async ({ entry, invalid }) => {
    const f = await seedKstarFormation(), input = await formationInput(f); await submit(input); await unrelatedOntologyRevision();
    if (invalid === 'source changed') await (await import('../../../../src/main/features/kstar/requirement-store')).replaceKstarRequirement(UID, { ...f.requirement, goalText: 'Source edited after admission.' });
    if (invalid === 'grant revoked') await (await import('../../../../src/main/features/recall/capture-settings')).updateRecallCaptureSettings(UID, { kstarDraftsEnabled: false });
    if (invalid === 'legacy proof') { delete input.kstarProvenance!.sourceRevision; delete input.kstarProvenance!.grantEpoch; }
    if (invalid === 'payload changed') input.judgment = 'Different body under the saved identity.';
    await expect(entry === 'submit' ? submit(input) : save(input)).rejects.toThrow(invalid === 'payload changed' ? /payload|conflict/ : /revision|grant|legacy/);
    expect(await (await import('../../../../src/main/features/recall/candidate-service')).listRecallCandidates(UID)).toHaveLength(1);
  });
});
