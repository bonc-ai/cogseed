import { describe, it, expect } from 'vitest';
import {
  readKstarAssets,
  readKstarExperience,
} from '../../../../../src/main/features/kb_agent/kstar/experience-provider';

const requirement = (overrides: Record<string, unknown> = {}) => ({
  schemaVersion: 1,
  ownerId: 'u1',
  id: 'req-1',
  taskId: 'task-1',
  conversationId: 'conversation-1',
  userMessageIds: [],
  episodeIds: [],
  status: 'closed',
  title: 'Closed interval maximum endpoint exercise',
  goalText: 'Solve the closed interval maximum endpoint exercise.',
  projectionIds: [],
  forecastId: 'forecast-1',
  prmReview: {
    expectedResult: 'Compare endpoints and critical points.',
    actualResult: 'The student solved the maximum endpoint exercise.',
    scores: { accuracy: 1, completeness: 1, usefulness: 1, clarity: 1 },
    weightedScore: 1,
    deltaR: 0,
    deltaA: 0,
    outcome: 'met_expected',
    attribution: { source: 'host', ruleId: 'rule-1' },
    reason: 'Endpoint comparison was complete.',
    confidence: 0.9,
    evidenceRefs: [{ kind: 'task', id: 'task-1', taxonomyVersion: 2, subtype: 'turn' }],
  },
  createdAt: '2026-11-20T00:00:00Z',
  updatedAt: '2026-11-21T00:00:00Z',
  ...overrides,
} as any);

const task = {
  schemaVersion: 1,
  ownerId: 'u1',
  id: 'task-1',
  conversationId: 'conversation-1',
  title: 'Closed interval maximum endpoint practice',
  status: 'closed',
  requirementIds: ['req-1'],
  createdAt: '2026-11-20T00:00:00Z',
  updatedAt: '2026-11-21T00:00:00Z',
} as any;

const forecast = {
  schemaVersion: 1,
  ownerId: 'u1',
  id: 'forecast-1',
  taskRunId: 'task-1',
  requirementId: 'req-1',
  input: {} as any,
  forecast: {
    aHat: { plan: ['Review endpoint examples'], expectedTools: [], expectedActors: [] },
    rHat: { summary: 'Solve the maximum endpoint exercise', acceptanceSignals: [], predictedFiles: [] },
    predictedRisks: [{
      ruleId: 'rule-risk',
      cause: 'Forgetting endpoint comparison',
      effect: 'The maximum value may be wrong.',
      mitigation: 'Always compare endpoints after critical points.',
      severity: 'high',
      deltaR: -0.2,
    }],
    forecastConfidence: 0.82,
  },
  createdAt: '2026-11-20T00:00:00Z',
} as any;

const deps = {
  listRequirements: async () => [requirement()],
  readTask: async () => task,
  readForecast: async () => forecast,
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
});

describe('readKstarExperience', () => {
  it('returns a related past task when query evidence matches', async () => {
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
      citation: 'kstar:requirement/req-1',
    });
    expect(result.relatedPastTasks[0].summary).toContain('solved the maximum endpoint');
    expect(result.relatedPastTasks[0].evidenceRefs).toContain('task:task-1');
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

  it('excludes open requirements', async () => {
    const result = await readKstarExperience({
      userId: 'u1',
      query: 'maximum endpoint exercise',
    }, {
      ...deps,
      listRequirements: async () => [requirement({ status: 'open' })],
    });
    expect(result.relatedPastTasks).toEqual([]);
    expect(result.degradationReason).toBe('kstar_empty');
  });

  it('maps forecast risks with the forecast citation', async () => {
    const result = await readKstarExperience({
      userId: 'u1',
      query: 'maximum endpoint exercise',
    }, deps);
    expect(result.forecasts).toHaveLength(1);
    expect(result.forecasts[0]).toMatchObject({
      forecastId: 'forecast-1',
      requirementId: 'req-1',
      risk: 'Forgetting endpoint comparison — The maximum value may be wrong.',
      recommendedAction: 'Always compare endpoints after critical points.',
      status: 'active',
      severity: 'high',
      confidence: 0.82,
      evidenceRefs: ['forecast:forecast-1'],
      citation: 'kstar:forecast/forecast-1',
    });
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

  it('does not return another owner’s KSTAR records', async () => {
    const result = await readKstarExperience({
      userId: 'u1',
      query: 'maximum endpoint exercise',
    }, {
      ...deps,
      listRequirements: async () => [requirement({ ownerId: 'u2' })],
    });
    expect(result.relatedPastTasks).toEqual([]);
    expect(result.forecasts).toEqual([]);
    expect(result.degradationReason).toBe('kstar_empty');
  });

  it('excludes failed forecasts and marks pending forecasts as candidates', async () => {
    const failed = await readKstarExperience({
      userId: 'u1',
      query: 'maximum endpoint exercise',
    }, {
      ...deps,
      listRequirements: async () => [requirement({ forecastStatus: 'failed' })],
    });
    expect(failed.forecasts).toEqual([]);
    expect(failed.relatedPastTasks).toHaveLength(1);

    const pending = await readKstarExperience({
      userId: 'u1',
      query: 'maximum endpoint exercise',
    }, {
      ...deps,
      listRequirements: async () => [requirement({ forecastStatus: 'pending' })],
    });
    expect(pending.forecasts[0]?.status).toBe('candidate');
  });

  it('degrades when the user has no usable KSTAR experience', async () => {
    const result = await readKstarExperience({
      userId: 'u1',
      query: 'maximum endpoint exercise',
    }, { ...deps, listRequirements: async () => [] });
    expect(result).toEqual({ relatedPastTasks: [], forecasts: [], degradationReason: 'kstar_empty' });
  });

  it('degrades instead of fabricating context when KSTAR reads fail', async () => {
    const result = await readKstarExperience({
      userId: 'u1',
      query: 'maximum endpoint exercise',
    }, {
      ...deps,
      listRequirements: async () => {
        throw new Error('store unavailable');
      },
    });
    expect(result).toEqual({ relatedPastTasks: [], forecasts: [], degradationReason: 'query_error' });
  });
});
