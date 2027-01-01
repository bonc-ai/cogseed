import { describe, it, expect } from 'vitest';
import {
  readKstarAssets,
  readKstarExperience,
} from '../../../../../src/main/features/kb_agent/kstar/experience-provider';

const botEnvelope = (overrides: Record<string, unknown> = {}) => ({
  schemaVersion: 1,
  id: 'env-1',
  ownerId: 'u1',
  botId: 'bot-math',
  conversationId: 'conversation-1',
  cogseedTaskId: 'task-1',
  legacyRequirementId: 'req-1',
  engineTrack: 'cogseed-native',
  triggerKind: 'interactive',
  learningPolicy: 'allowed',
  phase: 'closed',
  title: 'Closed interval maximum endpoint exercise',
  goalText: 'Solve the closed interval maximum endpoint exercise.',
  forecast: {
    forecastId: 'forecast-1',
    summary: 'Solve the maximum endpoint exercise; compare endpoints and critical points.',
    acceptanceSignals: ['Always compare endpoints after critical points.'],
    frozenAt: '2026-11-20T00:00:00Z',
    source: 'model_forecast',
  },
  knowledge: {
    ontologyDocIds: ['personal'],
    l1RuleIds: ['md-rule:personal:endpoint-1'],
    l2ReadRefs: [],
    skillCatalogIds: [],
    invokedSkills: [],
  },
  evidence: {
    toolCalls: [],
    producedFiles: [],
    writeReceipts: [],
    finalStatus: 'completed',
  },
  userConfirmation: { status: 'met' },
  review: {
    reviewId: 'ksr-1',
    status: 'completed',
    outcome: 'met_expected',
    reason: 'Endpoint comparison was complete.',
    lesson: 'Always compare endpoints after critical points.',
    confidence: 0.9,
    updatedAt: '2026-11-21T00:00:00Z',
  },
  createdAt: '2026-11-20T00:00:00Z',
  updatedAt: '2026-11-21T00:00:00Z',
  closedAt: '2026-11-21T00:00:00Z',
  ...overrides,
} as any);

const deps = {
  listEnvelopes: async () => [botEnvelope()],
};

const abilityAsset = (overrides: Record<string, unknown> = {}) => ({
  id: 'asset-endpoint',
  candidateId: 'candidate-1',
  reviewDecisionId: 'review-1',
  type: 'skill_method',
  title: '闭区间最值步骤',
  statement: '闭区间最值必须比较驻点和端点',
  value: '求导后比较所有候选点',
  evidenceRefs: [{ kind: 'asset', id: 'task-1', taxonomyVersion: 2 }],
  tags: ['闭区间', '最值'],
  scope: 'global',
  status: 'active',
  lifecycleStatus: 'user_confirmed_unverified',
  maturity: 'bud',
  version: '3',
  createdAt: '2026-01-01T00:00:00Z',
  updatedAt: '2026-01-02T00:00:00Z',
  ...overrides,
} as any);

describe('readKstarAssets', () => {
  it('retrieves and ranks a matching user-confirmed asset', async () => {
    const result = await readKstarAssets({
      userId: 'u1',
      query: '怎样求闭区间最大值和最小值？',
      problemType: 'closed-interval-extrema',
      concepts: ['闭区间', '最值', '端点'],
    }, {
      listAssets: async () => [abilityAsset()],
    });
    expect(result.degradationReason).toBeUndefined();
    expect(result.applicableAssets[0]).toMatchObject({
      assetId: 'asset-endpoint',
      assetType: 'skill',
      version: '3',
      status: 'active',
      citation: 'kstar:asset-endpoint@3',
      problemType: 'closed-interval-extrema',
    });
  });

  it('marks inferred assets as candidates and boosts mistake rules', async () => {
    const result = await readKstarAssets({
      userId: 'u1',
      query: '闭区间最值为什么容易错？',
      problemType: 'closed-interval-extrema',
      concepts: ['闭区间', '最值', '端点'],
    }, {
      listAssets: async () => [
        abilityAsset(),
        abilityAsset({
          id: 'asset-mistake',
          title: '易错点：忘记比较端点',
          statement: '闭区间最值漏掉端点会导致答案错误。',
          tags: ['闭区间', '最值', '错因'],
          lifecycleStatus: 'automatically_extracted_unverified',
          maturity: 'seed',
        }),
      ],
    });
    expect(result.applicableAssets[0]).toMatchObject({
      assetId: 'asset-mistake',
      assetType: 'mistake-rule',
      status: 'candidate',
    });
  });

  it('filters revoked assets through the shared runtime gate', async () => {
    const result = await readKstarAssets({
      userId: 'u1',
      query: '闭区间最值',
    }, {
      listAssets: async () => [abilityAsset({ status: 'revoked' })],
    });
    expect(result).toEqual({
      applicableAssets: [],
      degradationReason: 'kstar_empty',
    });
  });

  it('degrades instead of leaking an asset read failure', async () => {
    const result = await readKstarAssets({
      userId: 'u1',
      query: '闭区间最值',
    }, {
      listAssets: async () => {
        throw new Error('store unavailable');
      },
    });
    expect(result).toEqual({
      applicableAssets: [],
      degradationReason: 'query_error',
    });
  });

  it('recalls paraphrased ability assets with zero lexical overlap when semantic score meets threshold', async () => {
    const result = await readKstarAssets({
      userId: 'u1',
      query: '如何找连续函数在有界区间上的最高和最低取值',
      semantic: true,
    }, {
      listAssets: async () => [
        abilityAsset({ id: 'asset-sem-hit', title: '闭区间最值步骤', statement: '求导后比较驻点与边界点' }),
        abilityAsset({ id: 'asset-sem-noise', title: '无关资产', statement: '记录会议纪要模板' }),
      ],
      semanticRank: async () => ({
        status: 'ok',
        method: 'embedding',
        scores: new Map([
          ['asset-sem-hit', 0.82],
          ['asset-sem-noise', 0.15],
        ]),
      }),
    });
    expect(result.applicableAssets.map(a => a.assetId)).toEqual(['asset-sem-hit']);
  });
});

describe('readKstarExperience (envelope single-rail)', () => {
  it('returns a related past task and forecast when query evidence matches', async () => {
    const result = await readKstarExperience({
      userId: 'u1',
      query: 'How do I solve the maximum endpoint exercise?',
      problemType: 'closed-interval-extrema',
    }, deps);
    expect(result.degradationReason).toBeUndefined();
    expect(result.relatedPastTasks).toHaveLength(1);
    expect(result.relatedPastTasks[0]).toMatchObject({
      taskId: 'task-1',
      requirementId: 'req-1',
      outcome: 'success',
      citation: 'kstar:envelope/env-1',
    });
    expect(result.relatedPastTasks[0].evidenceRefs).toEqual(expect.arrayContaining([
      'envelope:env-1',
      'task:task-1',
      'review:ksr-1',
    ]));
    expect(result.forecasts).toHaveLength(1);
    expect(result.forecasts[0]).toMatchObject({
      forecastId: 'forecast-1',
      requirementId: 'req-1',
      recommendedAction: 'Always compare endpoints after critical points.',
      status: 'active',
      citation: 'kstar:forecast/forecast-1',
    });
  });

  it('excludes the current conversation from past examples', async () => {
    const result = await readKstarExperience({
      userId: 'u1',
      cid: 'conversation-1',
      query: 'maximum endpoint exercise',
    }, deps);
    expect(result.relatedPastTasks).toEqual([]);
    expect(result.degradationReason).toBe('kstar_empty');
  });

  it('excludes open envelopes, denied learningPolicy, and foreign owners', async () => {
    const result = await readKstarExperience({
      userId: 'u1',
      query: 'maximum endpoint exercise',
    }, {
      listEnvelopes: async () => [
        botEnvelope({ id: 'env-open', phase: 'open' }),
        botEnvelope({ id: 'env-denied', learningPolicy: 'denied' }),
        botEnvelope({ id: 'env-other', ownerId: 'u2' }),
      ],
    });
    expect(result.relatedPastTasks).toEqual([]);
    expect(result.forecasts).toEqual([]);
    expect(result.degradationReason).toBe('kstar_empty');
  });

  it('retrieves Chinese high-math experience from query concepts', async () => {
    const result = await readKstarExperience({
      userId: 'u1',
      query: '怎样求闭区间最大值和最小值？',
      problemType: 'closed-interval-extrema',
      concepts: ['连续性', '导数', '驻点', '极值', '端点', '闭区间'],
    }, deps);
    expect(result.relatedPastTasks[0]).toMatchObject({
      requirementId: 'req-1',
      problemType: 'closed-interval-extrema',
    });
    expect(result.relatedPastTasks[0].similarity).toBeGreaterThan(0);
  });

  it('degrades when the user has no usable KSTAR envelopes or store throws', async () => {
    const empty = await readKstarExperience({
      userId: 'u1',
      query: 'maximum endpoint exercise',
    }, { listEnvelopes: async () => [] });
    expect(empty).toEqual({ relatedPastTasks: [], forecasts: [], degradationReason: 'kstar_empty' });

    const failed = await readKstarExperience({
      userId: 'u1',
      query: 'maximum endpoint exercise',
    }, {
      listEnvelopes: async () => {
        throw new Error('store unavailable');
      },
    });
    expect(failed).toEqual({ relatedPastTasks: [], forecasts: [], degradationReason: 'query_error' });
  });

  it('recalls paraphrased envelopes with semantic ranking, scopes by workspaceId, and keeps scores normalized', async () => {
    const missedEnv = botEnvelope({
      id: 'env-canary',
      conversationId: 'conv-past-bot',
      cogseedTaskId: 'task-bot-1',
      legacyRequirementId: undefined,
      spaceId: 'space-prod',
      title: 'Production gateway canary rollback checklist',
      goalText: 'Verify gateway canary error rate before promoting traffic.',
      forecast: {
        summary: 'Hold traffic promotion when canary error rate rises.',
        acceptanceSignals: ['canary metrics verified'],
        frozenAt: '2026-12-20T00:00:00Z',
        source: 'model_forecast',
      },
      knowledge: {
        ontologyDocIds: ['personal'],
        l1RuleIds: ['md-rule:personal:canary-1'],
        l2ReadRefs: ['md-rule:personal:rollback-2'],
        skillCatalogIds: [],
        invokedSkills: [],
      },
      userConfirmation: { status: 'missed', note: 'Forgot to verify 5xx spike on canary node.' },
      review: {
        status: 'completed',
        outcome: 'worse_than_expected',
        lesson: 'Always inspect 5xx spike metrics before cutting over gateway traffic.',
        updatedAt: '2026-12-20T01:00:00Z',
      },
    });

    const scoped = await readKstarExperience({
      userId: 'u1',
      cid: 'conv-current',
      workspaceId: 'space-prod',
      query: 'gateway canary rollback checklist',
    }, {
      listEnvelopes: async () => [
        missedEnv,
        botEnvelope({ id: 'env-staging', spaceId: 'space-staging', title: 'Staging gateway canary rollback checklist' }),
        botEnvelope({ id: 'env-global', spaceId: undefined, title: 'Global gateway canary rollback checklist' }),
      ],
    });
    expect(scoped.relatedPastTasks.map(t => t.citation)).toEqual(expect.arrayContaining([
      'kstar:envelope/env-canary',
      'kstar:envelope/env-global',
    ]));
    expect(scoped.relatedPastTasks.map(t => t.citation)).not.toContain('kstar:envelope/env-staging');
    expect(scoped.relatedPastTasks[0]).toMatchObject({ outcome: 'failure' });
    expect(scoped.forecasts[0]).toMatchObject({ severity: 'high', status: 'active' });

    const semResult = await readKstarExperience({
      userId: 'u1',
      query: '灰度发布前如何检查网关异常回滚',
      semantic: true,
    }, {
      listEnvelopes: async () => [missedEnv],
      semanticRank: async (_uid, _query, candidates) => {
        expect(candidates.map(c => c.id)).toEqual(['env:env-canary']);
        return {
          status: 'ok',
          method: 'embedding',
          scores: new Map([['env:env-canary', 0.86]]),
        };
      },
    });
    expect(semResult.relatedPastTasks.map(t => t.citation)).toEqual(['kstar:envelope/env-canary']);

    // Beyond 60 candidates in semantic mode, tail lexical matches stay on [0, 1] scale.
    const manyEnvelopes = Array.from({ length: 65 }, (_, idx) => botEnvelope({
      id: `env-many-${idx}`,
      cogseedTaskId: `task-many-${idx}`,
      title: `Gateway canary item ${idx}`,
      goalText: idx === 0 ? 'gateway canary rollback checklist priority' : 'gateway canary checklist',
      updatedAt: `2026-12-${String(20 - Math.floor(idx / 10)).padStart(2, '0')}T00:${String(idx % 60).padStart(2, '0')}:00Z`,
    }));
    const scaleRes = await readKstarExperience({
      userId: 'u1',
      query: 'gateway canary rollback checklist',
      semantic: true,
      maxPastTasks: 2,
    }, {
      listEnvelopes: async () => manyEnvelopes,
      semanticRank: async () => ({
        status: 'ok',
        method: 'embedding',
        scores: new Map([['env:env-many-0', 0.95]]),
      }),
    });
    expect(scaleRes.relatedPastTasks[0].citation).toBe('kstar:envelope/env-many-0');
    expect(scaleRes.relatedPastTasks[0].similarity).toBeLessThanOrEqual(1);
  });
});
