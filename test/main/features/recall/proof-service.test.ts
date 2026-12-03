import { seedStoredAbilityAsset } from '../../../helpers/stored-ability-asset';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
let tmp: string; let previous: string | undefined;
const RULE_BOUNDARY = { applicableWhen: ['reviewing governed work'], forbiddenWhen: ['outside the review scope'] };
beforeEach(() => { vi.resetModules(); tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cogseed-recall-proof-')); previous = process.env.COGSEED_WORKSPACE_ROOT; process.env.COGSEED_WORKSPACE_ROOT = tmp; });
afterEach(() => { if (previous === undefined) delete process.env.COGSEED_WORKSPACE_ROOT; else process.env.COGSEED_WORKSPACE_ROOT = previous; fs.rmSync(tmp, { recursive: true, force: true }); });
async function modules() { const [projection, proofs, assets] = await Promise.all([import('../../../../src/main/features/recall/context-projection'), import('../../../../src/main/features/recall/proof-service'), import('../../../../src/main/features/recall/asset-service')]); return { projection, proofs, assets }; }
async function confirmedProjection() {
  const { projection } = await modules();
  const now = new Date().toISOString();
  const asset = await seedStoredAbilityAsset('user-a', {
    schemaVersion: 1, ownerId: 'user-a', id: 'aa-proof-1', candidateId: 'cand-proof-1', reviewDecisionId: 'rd_proof_1',
    type: 'rule', title: 'Evidence record habit', statement: 'Record decision evidence.', ...RULE_BOUNDARY,
    evidenceRefs: [], scope: 'review', status: 'active', maturity: 'seed', version: '1',
    lifecycleStatus: 'user_confirmed_unverified', createdAt: now, updatedAt: now,
  }, { actor: 'system', reason: 'seed' });
  const preview = await projection.previewContextProjection('user-a', {
    taskRunId: 'task-a', purpose: 'review', explicitAssetIds: [asset.id], authorization: 'user_confirmed',
  });
  return { asset, projection: await projection.confirmContextProjection('user-a', preview.id) };
}
async function realReceipt(assetId: string, executionId: string) { const receipts = await import('../../../../src/main/features/p3394/context-reuse-receipt'); return receipts.prepareReceipt('user-a', { executionId, targetSessionId: `session-${executionId}`, reusedRefs: [`asset:${assetId}@v1`], omittedRefs: [], permissionMode: 'read-only', allowedScopes: ['cognition:inherited'], boundary: 'real' }, { sessionId: `session-${executionId}` }); }

function seedAliasAsset(): string {
  const assetId = 'aa-proof-alias';
  const now = new Date().toISOString();
  const store = {
    schemaVersion: 1, objects: {}, homes: [], appliedDeltas: {}, appliedOrder: [], updatedAt: now,
    compatibility: {
      mode: 'unified', revision: 1, migratedAt: now, pendingProjection: false,
      records: { 'ability-assets': {}, candidates: {} }, po: { groups: [], trash: [] },
      assetAliases: { [assetId]: {
        schemaVersion: 2, ownerId: 'user-a', id: assetId, type: 'rule', title: 'Evidence record habit', scope: 'general',
        status: 'active', version: '1', activeVersion: '1', createdAt: now, updatedAt: now, recordId: 'rule-proof-alias',
        candidateId: 'cand-proof-alias', reviewDecisionId: 'rd_proof_alias', evidenceRefs: [],
        ontologyRefs: [{ groupId: 'mod-proof', moduleId: 'mod-proof', recordId: 'rule-proof-alias', versionPolicy: 'current' }],
      } },
    },
    ontology: {
      schemaVersion: 1, ownerId: 'user-a', revision: 1,
      records: {
        'mod-proof': { id: 'mod-proof', kind: 'module', version: 1, status: 'active', access: 'task', createdAt: now, updatedAt: now,
          source: { kind: 'legacy', label: 'seed' }, name: '验证', description: '', scope: { kind: 'personal' } },
        'rule-proof-alias': { id: 'rule-proof-alias', kind: 'rule', moduleId: 'mod-proof', version: 1, status: 'active', access: 'task',
          createdAt: now, updatedAt: now, source: { kind: 'legacy', label: 'seed' }, name: 'Evidence record habit',
          requirement: 'Record decision evidence.', strength: 'required', condition: null, effect: { kind: 'note' }, exception: '' },
      },
      history: [], receipts: {},
    },
  };
  const dir = path.join(tmp, 'user-a', 'cloud', 'cognition');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'cognition-store.json'), JSON.stringify(store, null, 2));
  return assetId;
}


describe('Recall transfer and effectiveness proofs', () => {
  it('freezes expected assets and does not accept an unrelated artifact as better effectiveness evidence', async () => {
    const { asset, projection } = await confirmedProjection(); const { proofs, assets } = await modules();
    const prepared = await proofs.prepareTransferProof('user-a', { projectionId: projection.id, executionId: 'exec-a', expectedResultSnapshot: 'Decision includes evidence and rationale.' });
    expect(prepared.status).toBe('prepared'); expect(prepared.assetVersions).toEqual([{ assetId: asset.id, version: '1' }]);
    const receipt = await realReceipt(asset.id, 'receipt-exec-a');
    const completed = await proofs.completeTransferProofWithReceipt('user-a', prepared.id, { status: 'succeeded', receiptExecutionId: receipt.executionId, observedTransfer: 'Evidence was injected.' });
    expect(completed).toMatchObject({ status: 'succeeded', receiptId: receipt.receiptId, receiptExecutionId: receipt.executionId });
    expect((await assets.readAbilityAsset('user-a', asset.id)).maturity).toBe('transfer_validated');
    const evaluation = await proofs.evaluateEffectivenessProof('user-a', { transferProofId: prepared.id, outcome: 'better', observedResult: 'Review quality improved.', evidenceRefs: [{ kind: 'artifact', id: 'artifact-a' }] });
    expect(evaluation.status).toBe('valid'); expect(evaluation.outcome).toBe('insufficient_evidence');
    expect((await assets.readAbilityAsset('user-a', asset.id)).maturity).toBe('transfer_validated');
  });

  it('rejects effectiveness before successful transfer and yields an explicit governance recommendation for negative outcomes', async () => {
    const { asset, projection } = await confirmedProjection(); const { proofs } = await modules();
    const prepared = await proofs.prepareTransferProof('user-a', { projectionId: projection.id, executionId: 'exec-a', expectedResultSnapshot: 'Expected result.' });
    await expect(proofs.evaluateEffectivenessProof('user-a', { transferProofId: prepared.id, outcome: 'better', observedResult: 'better', evidenceRefs: [] })).rejects.toThrow(/successful transfer/i);
    const receipt = await realReceipt(asset.id, 'receipt-exec-negative');
    await proofs.completeTransferProofWithReceipt('user-a', prepared.id, { status: 'succeeded', receiptExecutionId: receipt.executionId, observedTransfer: 'done' });
    const evaluation = await proofs.evaluateEffectivenessProof('user-a', { transferProofId: prepared.id, outcome: 'worse', observedResult: 'Regression observed.', evidenceRefs: [] });
    expect(evaluation.recommendedAction).toBe('pause');
  });

  it('does not advance maturity or allow effectiveness when a transfer has no trusted receipt', async () => {
    const { asset, projection } = await confirmedProjection(); const { proofs, assets } = await modules();
    const prepared = await proofs.prepareTransferProof('user-a', { projectionId: projection.id, executionId: 'exec-unverified', expectedResultSnapshot: 'Expected result.' });
    const completed = await proofs.completeTransferProof('user-a', prepared.id, { status: 'succeeded', observedTransfer: 'Task completed without a verified reuse receipt.' });

    expect(completed).toMatchObject({ status: 'succeeded' });
    expect(completed.receiptId).toBeUndefined();
    expect(completed.receiptExecutionId).toBeUndefined();
    expect((await assets.readAbilityAsset('user-a', asset.id)).maturity).not.toBe('transfer_validated');
    await expect(proofs.evaluateEffectivenessProof('user-a', { transferProofId: prepared.id, outcome: 'better', observedResult: 'better', evidenceRefs: [{ kind: 'artifact', id: 'artifact-a' }] })).rejects.toThrow(/verified transfer receipt/i);
  });

  it.each([
    { name: 'missing evidence', evidenceRefs: [] },
    { name: 'invalid evidence', evidenceRefs: [{ kind: 'artifact', id: '' }] },
  ])('keeps positive feedback at transfer maturity when it has $name', async ({ evidenceRefs }) => {
    const { asset, projection } = await confirmedProjection(); const { proofs, assets } = await modules();
    const prepared = await proofs.prepareTransferProof('user-a', { projectionId: projection.id, executionId: 'exec-insufficient', expectedResultSnapshot: 'Expected result.' });
    const receipt = await realReceipt(asset.id, `receipt-${evidenceRefs.length ? 'invalid' : 'missing'}-evidence`);
    await proofs.completeTransferProofWithReceipt('user-a', prepared.id, { status: 'succeeded', receiptExecutionId: receipt.executionId, observedTransfer: 'done' });

    const evaluation = await proofs.evaluateEffectivenessProof('user-a', { transferProofId: prepared.id, outcome: 'better', observedResult: 'User reported improvement.', evidenceRefs });
    expect(evaluation).toMatchObject({ outcome: 'insufficient_evidence', status: 'valid', evidenceRefs: [] });
    expect((await assets.readAbilityAsset('user-a', asset.id)).maturity).toBe('transfer_validated');
  });

  it('rejects receipts that do not cover the projected assets without consuming the prepared proof', async () => {
    const { projection } = await confirmedProjection(); const { proofs } = await modules();
    const prepared = await proofs.prepareTransferProof('user-a', { projectionId: projection.id, executionId: 'exec-forged', expectedResultSnapshot: 'Expected result.' });
    const receipt = await realReceipt('aa-unrelated-asset', 'receipt-exec-forged');
    await expect(proofs.completeTransferProofWithReceipt('user-a', prepared.id, { status: 'succeeded', receiptExecutionId: receipt.executionId, observedTransfer: 'done' })).rejects.toThrow(/does not prove/i);
    await expect(proofs.listTransferProofs('user-a')).resolves.toEqual([expect.objectContaining({ id: prepared.id, status: 'prepared' })]);
  });

  it('closes the reuse receipt when the transfer proof completes with it (M-5)', async () => {
    const { asset, projection } = await confirmedProjection(); const { proofs } = await modules();
    const receipts = await import('../../../../src/main/features/p3394/context-reuse-receipt');
    const prepared = await proofs.prepareTransferProof('user-a', { projectionId: projection.id, executionId: 'exec-closure', expectedResultSnapshot: 'Expected result.' });
    const receipt = await realReceipt(asset.id, 'receipt-exec-closure');
    expect(receipt.status).toBe('prepared');
    expect(receipt.completedAt).toBeUndefined();

    await proofs.completeTransferProofWithReceipt('user-a', prepared.id, { status: 'succeeded', receiptExecutionId: receipt.executionId, observedTransfer: 'Evidence was injected.' });

    // 迁移证明完成后，锚点回执必须从 prepared 落成 completed（M-5）。
    const closed = await receipts.readReceipt('user-a', receipt.executionId);
    expect(closed.status).toBe('completed');
    expect(closed.completedAt).toBeDefined();
    // 幂等：回执层对同状态重放已按 no-op 成功返回（completeReceipt），
    // proof 层仍拒绝重复完成同一迁移证明。
    await expect(proofs.completeTransferProofWithReceipt('user-a', prepared.id, { status: 'succeeded', receiptExecutionId: receipt.executionId, observedTransfer: 'Evidence was injected.' })).rejects.toThrow(/already complete/i);
  });

  it('does not close the receipt when the transfer proof is degraded (M-5)', async () => {
    const { asset, projection } = await confirmedProjection(); const { proofs } = await modules();
    const receipts = await import('../../../../src/main/features/p3394/context-reuse-receipt');
    const prepared = await proofs.prepareTransferProof('user-a', { projectionId: projection.id, executionId: 'exec-degraded-close', expectedResultSnapshot: 'Expected result.' });
    const receipt = await realReceipt(asset.id, 'receipt-exec-degraded-close');

    await proofs.completeTransferProofWithReceipt('user-a', prepared.id, { status: 'degraded', receiptExecutionId: receipt.executionId, observedTransfer: 'Partial evidence.' });

    const stored = await receipts.readReceipt('user-a', receipt.executionId);
    expect(stored.status).toBe('prepared');
  });

  it('completes proofs for retired alias identities without writing legacy maturity', async () => {
    const { projection, proofs } = await modules();
    const assetId = seedAliasAsset();
    const preview = await projection.previewContextProjection('user-a', {
      taskRunId: 'task-alias', purpose: 'review', explicitAssetIds: [assetId], authorization: 'user_confirmed',
    });
    const confirmed = await projection.confirmContextProjection('user-a', preview.id);
    const prepared = await proofs.prepareTransferProof('user-a', { projectionId: confirmed.id, executionId: 'exec-alias', expectedResultSnapshot: 'Expected result.' });
    const receipt = await realReceipt(assetId, 'receipt-exec-alias');

    const completed = await proofs.completeTransferProofWithReceipt('user-a', prepared.id, {
      status: 'succeeded', receiptExecutionId: receipt.executionId, observedTransfer: 'Evidence was injected.',
    });
    expect(completed.status).toBe('succeeded');
    expect(fs.existsSync(path.join(tmp, 'user-a', 'cloud', 'recall', 'records', 'ability-assets', `${assetId}.json`))).toBe(false);
  });
});
