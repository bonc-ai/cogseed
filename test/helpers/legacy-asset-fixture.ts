import { randomBytes } from 'node:crypto';
import type { RecallCandidateRecord, RecallAbilityAssetRecord } from '../../src/main/features/recall/candidate-service';

/** Test-only compatibility fixture: write a legacy ability asset directly for
 * tests of retained read/version/proof behavior. It does not restore the retired
 * product promotion path; new product flows must use ontology or SKILL. */
export async function promoteLegacyCandidateForTest(
  userId: string,
  candidate: RecallCandidateRecord,
  overrides: Partial<RecallAbilityAssetRecord> = {},
): Promise<RecallAbilityAssetRecord> {
  const { initializeAbilityAsset } = await import('../../src/main/features/recall/asset-service');
  const { writeRecallJsonRecord } = await import('../../src/main/features/recall/store');
  const now = new Date().toISOString();
  const assetId = `aa-test-${candidate.id.slice(-12)}-${randomBytes(3).toString('hex')}`;
  const asset = {
    schemaVersion: 2,
    ownerId: userId,
    id: assetId,
    candidateId: candidate.id,
    sourceCandidateIds: [candidate.id],
    reviewDecisionId: candidate.reviewDecisionId || `rd_test_${candidate.id.slice(-8)}`,
    type: candidate.suggestedType,
    ...(candidate.contentCategory ? { contentCategory: candidate.contentCategory } : {}),
    title: candidate.summary || candidate.judgment.slice(0, 40),
    statement: candidate.judgment,
    ...(candidate.value !== undefined ? { value: candidate.value } : {}),
    evidenceRefs: candidate.evidenceRefs,
    scope: candidate.suggestedScope || 'general',
    ...(candidate.spaceId ? { spaceId: candidate.spaceId } : {}),
    ...(candidate.applicableWhen ? { applicableWhen: candidate.applicableWhen } : {}),
    ...(candidate.forbiddenWhen ? { forbiddenWhen: candidate.forbiddenWhen } : {}),
    status: 'active',
    lifecycleStatus: 'user_confirmed_unverified',
    maturity: 'bud',
    version: '1',
    createdAt: now,
    updatedAt: now,
    ...overrides,
  } as RecallAbilityAssetRecord;
  await writeRecallJsonRecord(userId, 'ability-assets', assetId, asset);
  await initializeAbilityAsset(userId, asset, { actor: 'user', reason: 'test legacy compatibility fixture' });
  return asset;
}