import { describe, it, expect } from 'vitest';
import { rankKstarSemanticCandidates } from '../../../../../src/main/features/kb_agent/kstar/semantic-ranker';
import { readKstarAssets } from '../../../../../src/main/features/kb_agent/kstar/experience-provider';
import type { RecallAbilityAssetRecord } from '../../../../../src/main/features/recall/candidate-service';

const asset = (overrides: Record<string, unknown> = {}) => ({
  id: 'asset-lexical',
  candidateId: 'candidate-1',
  reviewDecisionId: 'review-1',
  type: 'rule',
  title: '闭区间最值必须比较端点',
  statement: '闭区间最值必须比较驻点和端点。',
  evidenceRefs: [],
  tags: [],
  scope: 'global',
  status: 'active',
  lifecycleStatus: 'user_confirmed_unverified',
  maturity: 'bud',
  version: '1',
  createdAt: '2026-01-01T00:00:00Z',
  updatedAt: '2026-01-01T00:00:00Z',
  ...overrides,
} as RecallAbilityAssetRecord);

describe('KSTAR semantic recall', () => {
  it('ranks paraphrases by embedding similarity and degrades safely', async () => {
    const query = [1, 0];
    const paraphrase = [0.9, 0.1];
    const unrelated = [0, 1];
    const result = await rankKstarSemanticCandidates('u1', query, [
      { id: 'unrelated', text: 'other' },
      { id: 'paraphrase', text: 'same meaning' },
    ], {
      embedTexts: async texts => texts.map(text =>
        text === 'same meaning' ? paraphrase : text === 'other' ? unrelated : query),
    });
    expect(result.status).toBe('ok');
    expect(result.scores.get('paraphrase')).toBeGreaterThan(result.scores.get('unrelated')!);
    const degraded = await rankKstarSemanticCandidates('u1', query, [
      { id: 'a', text: 'a' },
    ], { embedTexts: async () => [null, null] });
    expect(degraded).toMatchObject({ status: 'degraded', reason: 'embedding_unavailable' });
  });

  it('recovers a semantically similar asset that lexical signals miss', async () => {
    const result = await readKstarAssets({
      userId: 'u1',
      query: 'global extrema on an interval',
      semantic: true,
      maxAssets: 2,
    }, {
      listAssets: async () => [asset({ id: 'asset-paraphrase', title: 'interval extrema comparison', statement: 'compare endpoints' })],
      semanticRank: async (_userId, query, candidates) => ({
        status: 'ok',
        method: 'embedding',
        scores: new Map(candidates.map(candidate => [candidate.id, candidate.id === 'asset-paraphrase' ? 0.82 : 0])),
      }),
    });
    expect(result.applicableAssets).toHaveLength(1);
    expect(result.applicableAssets[0]?.assetId).toBe('asset-paraphrase');
  });
});
