import { describe, expect, it, vi } from 'vitest';
import type { KstarEpisodeRecord } from '../../../../src/main/features/kstar/types';

vi.mock('../../../../src/main/features/recall/standing-preference-guidance', () => ({
  readOntologyAssetGuidance: () => ({
    source: 'ontology', status: 'active',
    body: 'Keep every architecture decision in the shared decision log.',
    applicableWhen: [], forbiddenWhen: [],
  }),
}));
vi.mock('../../../../src/main/features/kstar/knowledge-audit', () => ({
  auditKstarKnowledge: vi.fn(async () => ({
    schemaVersion: 1,
    status: 'partial',
    basis: 'read',
    declared: { basis: 'read', refs: [{ kind: 'ontology', id: 'rule-a' }] },
    ontologyRead: [],
    ontologyMissing: [{ id: 'rule-a' }],
    skillRead: [],
    skillsMissing: [],
    skillsUnverified: [],
    noneDeclaredWithCandidates: [],
  })),
}));

vi.mock('../../../../src/main/features/cognition/knowledge-service', () => ({
  readKnowledgeRecord: vi.fn(async (userId: string, assetId: string) => ({
    id: assetId, title: 'Decision log rule', type: 'rule', status: 'active',
    statement: 'Keep every architecture decision in the shared decision log.',
    scope: 'general', maturity: 'transfer_validated', evidenceRefs: [], version: '2', activeVersion: '1',
    createdAt: '2026-08-01T00:00:00.000Z', updatedAt: '2026-09-01T00:00:00.000Z',
  })),
}));

function episode(overrides: Partial<KstarEpisodeRecord> = {}): KstarEpisodeRecord {
  return {
    schemaVersion: 1,
    ownerId: 'user-a',
    id: 'kse-run-a',
    sessionId: 'gconv-cid-a',
    taskRunId: 'run-a',
    k: { memoryRefs: [], contextRefs: [], abilityAssetRefs: [] },
    s: { workspaceId: 'workspace-a' },
    t: { userGoal: 'Fix the login bug and make the tests pass.', constraints: [] },
    a: {
      toolCalls: [
        { name: 'read_file', status: 'ok' },
        { name: 'write_file', status: 'ok' },
      ],
      agentActions: [],
    },
    r: {
      status: 'completed',
      finalText: 'Fixed the login bug.',
      producedFiles: ['auth.ts'],
    },
    evidenceRefs: [{ kind: 'execution', id: 'run-a' }],
    createdAt: '2026-08-08T00:00:00.000Z',
    updatedAt: '2026-08-08T00:01:00.000Z',
    ...overrides,
  };
}

describe('KSTAR review inference', () => {
  it('builds an objective met-expectation review from recorded verification evidence without a model', async () => {
    const inference = await import('../../../../src/main/features/kstar/review-inference');
    const runModel = vi.fn(async () => { throw new Error('must not run'); });

    const result = await inference.inferKstarReview('user-a', episode({
      r: {
        status: 'completed',
        finalText: 'Fixed the login bug and all tests pass.',
        producedFiles: ['auth.ts', 'auth.test.ts'],
        verification: { command: 'npm test', passed: true },
      },
    }), { runModel });

    expect(runModel).not.toHaveBeenCalled();
    expect(result).toMatchObject({
      reviewState: 'inferred',
      inferenceMethod: 'deterministic',
      needsConfirmation: false,
      review: {
        expectedResult: 'Fix the login bug and make the tests pass.',
        outcome: 'met_expected',
        deltaR: 0,
        deltaA: 0,
        confidence: 0.95,
      },
    });
    expect(result.review.actualResult).toContain('Fixed the login bug');
    expect(result.review.actualResult).toContain('auth.test.ts');
  });

  it('把任务引用的在用版资产带进复盘输入（版本组归因依据）', async () => {
    const inference = await import('../../../../src/main/features/kstar/review-inference');
    let capturedMessage = '';
    const runModel = vi.fn(async ({ message }: { message: string }) => {
      capturedMessage = message;
      return JSON.stringify({ outcome: 'worse_than_expected', attribution: 'knowledge_gap', confidence: 0.8 });
    });
    await inference.inferKstarReview('user-a', episode({
      k: { memoryRefs: [], contextRefs: [], abilityAssetRefs: ['asset-fuse-1'] },
    }), { runModel });

    // 隔离布尔已拆除：复盘需要看到任务当时用的资产，才能判断
    // asset_outdated 这类归因；读取失败的资产静默跳过，结构仍然在。
    expect(capturedMessage).toContain('referencedAssets');
    // 资产正文随引用一起进复盘输入（此前被隔离布尔挡掉）。
    expect(capturedMessage).toContain('asset-fuse-1');
    expect(capturedMessage).toContain('Decision log rule');
  });

  it('downgrades a dialogue-only success claim that has no verifiable evidence', async () => {
    const inference = await import('../../../../src/main/features/kstar/review-inference');
    const runModel = vi.fn(async () => JSON.stringify({
      outcome: 'met_expected',
      attribution: 'unclear',
      deltaR: 0,
      deltaA: 0,
      reason: 'The reply says the request was fully handled.',
      confidence: 0.9,
      needsConfirmation: false,
    }));

    // 纯对话交付：没有产出文件、没有核对记录，模型只能读到自己的回复。
    const result = await inference.inferKstarReview('user-a', episode({
      r: { status: 'completed', finalText: '已按你的要求处理完毕。', producedFiles: [] },
    }), { runModel });

    expect(result.review).toMatchObject({
      outcome: 'unclear',
      deltaR: 'unknown',
      confidence: expect.any(Number),
    });
    expect(result.review.confidence).toBeLessThanOrEqual(0.4);
    expect(result.review.reason).toContain('unverified');
    // 自述不能进学习原料：置信度低于沉淀闸门且 outcome 不是达成。
    expect(result.review.outcome).not.toBe('met_expected');
  });

  it('keeps a model success claim when the task produced an artifact', async () => {
    const inference = await import('../../../../src/main/features/kstar/review-inference');
    const runModel = vi.fn(async () => JSON.stringify({
      outcome: 'met_expected',
      attribution: 'unclear',
      deltaR: 0,
      deltaA: 0,
      reason: 'The report was produced and matches the request.',
      confidence: 0.85,
      needsConfirmation: false,
    }));

    const result = await inference.inferKstarReview('user-a', episode(), { runModel });
    expect(result.review).toMatchObject({ outcome: 'met_expected', confidence: 0.85 });
  });

  it('uses strict model analysis for a completed task without objective verification', async () => {    const inference = await import('../../../../src/main/features/kstar/review-inference');
    const runModel = vi.fn(async () => JSON.stringify({
      outcome: 'worse_than_expected',
      attribution: 'skill_gap',
      deltaR: -0.4,
      deltaA: -0.2,
      reason: 'The implementation was completed, but no verification was recorded.',
      confidence: 0.82,
      needsConfirmation: false,
    }));

    const result = await inference.inferKstarReview('user-a', episode(), { runModel });

    expect(runModel).toHaveBeenCalledOnce();
    expect(result).toMatchObject({
      reviewState: 'inferred',
      inferenceMethod: 'model',
      needsConfirmation: false,
      review: {
        outcome: 'worse_than_expected',
        attribution: 'skill_gap',
        deltaR: -0.4,
        deltaA: -0.2,
        confidence: 0.82,
      },
    });
  });

  it('degrades malformed or unavailable model analysis to a conservative inferred review without pausing the user', async () => {
    const inference = await import('../../../../src/main/features/kstar/review-inference');

    for (const text of [
      '```json\n{"outcome":"met_expected"}\n```',
      '{"outcome":"invented","attribution":"skill_gap","deltaR":0,"deltaA":0,"reason":"x","confidence":1,"needsConfirmation":false}',
      '{"outcome":"met_expected","attribution":"unclear","deltaR":0,"deltaA":0,"reason":"","confidence":1,"needsConfirmation":false}',
    ]) {
      const result = await inference.inferKstarReview('user-a', episode(), { runModel: async () => text });
      expect(result).toMatchObject({
        reviewState: 'inferred',
        inferenceMethod: 'unknown',
        needsConfirmation: false,
        review: { outcome: 'unclear', deltaR: 'unknown', deltaA: 'unknown', confidence: 0 },
      });
    }
  });

  it('reasons attribution and lesson via the model when a forecast exists (gap → cause → reusable asset)', async () => {
    const inference = await import('../../../../src/main/features/kstar/review-inference');
    const runModel = vi.fn(async () => JSON.stringify({
      outcome: 'worse_than_expected',
      attribution: 'rule_gap',
      deltaR: -0.5,
      deltaA: -0.3,
      reason: 'The forecast expected a state check that the execution skipped.',
      confidence: 0.85,
      needsConfirmation: false,
      lesson: 'OAuth callbacks must exchange the code only after validating state, otherwise invalid sessions are accepted.',
    }));

    const result = await inference.inferKstarReview('user-a', episode(), {
      forecast: {
        aHat: { plan: ['Check state', 'Exchange code'], expectedTools: ['read_file'], expectedActors: ['commander'] },
        rHat: { summary: 'Login fixed and tests pass', acceptanceSignals: ['tests pass'], predictedFiles: ['auth.ts'] },
        predictedRisks: [],
        selectedCandidateId: 'cand-a',
      },
      selectedAssetTypes: ['rule'],
      runModel,
    });

    expect(runModel).toHaveBeenCalledTimes(1);
    const message = JSON.parse(runModel.mock.calls[0][0].message);
    expect(message.delta).toMatchObject({ deltaA: expect.any(Number) });
    expect(message.forecast.predictedResult.acceptanceSignals).toEqual(['tests pass']);
    expect(result).toMatchObject({
      reviewState: 'inferred',
      inferenceMethod: 'model',
      needsConfirmation: false,
      review: {
        attribution: 'rule_gap',
        reason: 'The forecast expected a state check that the execution skipped.',
        lesson: 'OAuth callbacks must exchange the code only after validating state, otherwise invalid sessions are accepted.',
      },
    });
  });

  it('drops an English lesson from a Chinese task at the language gate', async () => {
    const inference = await import('../../../../src/main/features/kstar/review-inference');
    const runModel = vi.fn(async () => JSON.stringify({
      outcome: 'better_than_expected',
      attribution: 'unclear',
      deltaR: 0.3,
      deltaA: 0.2,
      reason: 'Task completed faster than predicted.',
      confidence: 0.8,
      needsConfirmation: false,
      lesson: 'For well-known factual city profiles, skip explicit information-gathering plan steps.',
    }));

    const result = await inference.inferKstarReview('user-a', episode({
      t: { userGoal: '帮我写一份广州城市的资料，500 字', constraints: [] },
    }), {
      forecast: {
        aHat: { plan: ['Gather', 'Write'], expectedTools: ['read_file'], expectedActors: ['commander'] },
        rHat: { summary: 'City profile written', acceptanceSignals: [], predictedFiles: [] },
        predictedRisks: [],
        selectedCandidateId: 'cand-a',
      },
      selectedAssetTypes: ['rule'],
      runModel,
    });

    // 语言硬闸：中文任务产出的英文 lesson 被丢弃，绝不进候选池。
    expect(result).toMatchObject({ reviewState: 'inferred', inferenceMethod: 'model' });
    expect(result.review.lesson).toBeUndefined();
    expect(result.review.reason).toBe('Task completed faster than predicted.');
  });

  it('keeps a same-language lesson from the model', async () => {
    const inference = await import('../../../../src/main/features/kstar/review-inference');
    const runModel = vi.fn(async () => JSON.stringify({
      outcome: 'better_than_expected',
      attribution: 'unclear',
      deltaR: 0.3,
      deltaA: 0.2,
      reason: '任务比预期更快完成。',
      confidence: 0.8,
      needsConfirmation: false,
      lesson: '写城市资料时应先收集数据再成文，避免编造。',
    }));

    const result = await inference.inferKstarReview('user-a', episode({
      t: { userGoal: '帮我写一份广州城市的资料，500 字', constraints: [] },
    }), {
      forecast: {
        aHat: { plan: ['Gather', 'Write'], expectedTools: ['read_file'], expectedActors: ['commander'] },
        rHat: { summary: 'City profile written', acceptanceSignals: [], predictedFiles: [] },
        predictedRisks: [],
        selectedCandidateId: 'cand-a',
      },
      selectedAssetTypes: ['rule'],
      runModel,
    });

    expect(result.review.lesson).toBe('写城市资料时应先收集数据再成文，避免编造。');
  });

  it('falls back to deterministic reconciliation when the model is unavailable', async () => {
    const inference = await import('../../../../src/main/features/kstar/review-inference');
    const runModel = vi.fn(async () => { throw new Error('model down'); });

    const result = await inference.inferKstarReview('user-a', episode(), {
      forecast: {
        aHat: { plan: ['Check state', 'Exchange code'], expectedTools: ['read_file'], expectedActors: ['commander'] },
        rHat: { summary: 'Login fixed and tests pass', acceptanceSignals: ['tests pass'], predictedFiles: ['auth.ts'] },
        predictedRisks: [],
        selectedCandidateId: 'cand-a',
      },
      selectedAssetTypes: ['rule'],
      runModel,
    });

    expect(result.inferenceMethod).toBe('deterministic');
    expect(result.review).toMatchObject({ deltaR: 0, deltaA: 0, outcome: 'met_expected' });
  });

  it('classifies failed terminal status deterministically and never needs model self-judgment', async () => {
    const inference = await import('../../../../src/main/features/kstar/review-inference');
    const runModel = vi.fn(async () => { throw new Error('must not run'); });
    const result = await inference.inferKstarReview('user-a', episode({
      r: { status: 'failed', producedFiles: [], failureKind: 'tool', failureCode: 'E_WRITE' },
    }), { runModel });

    expect(runModel).not.toHaveBeenCalled();
    expect(result).toMatchObject({
      reviewState: 'inferred',
      inferenceMethod: 'deterministic',
      review: {
        outcome: 'worse_than_expected',
        attribution: 'execution_gap',
        deltaR: -1,
        confidence: 0.95,
      },
    });
  });

  it('accepts model secondary attribution only when it cites an Episode evidence id（坏引用只丢条目不废评审）', async () => {
    const inference = await import('../../../../src/main/features/kstar/review-inference');
    const result = await inference.inferKstarReview('user-a', episode(), {
      runModel: async () => JSON.stringify({
        outcome: 'worse_than_expected',
        attribution: 'execution_gap',
        deltaR: -0.4,
        deltaA: -0.2,
        reason: 'The recorded execution missed a required check.',
        confidence: 0.85,
        needsConfirmation: false,
        attributionDetails: [{
          category: 'execution_error',
          confidence: 0.8,
          evidenceRefIds: ['execution:run-a'],
        }],
      }),
    });

    expect(result.review.attributionDetails).toMatchObject([{
      category: 'execution_error',
      source: 'model',
      evidenceRefs: [{ kind: 'execution', id: 'run-a' }],
    }]);

    const rejected = await inference.inferKstarReview('user-a', episode(), {
      runModel: async () => JSON.stringify({
        outcome: 'worse_than_expected',
        attribution: 'execution_gap',
        deltaR: -0.4,
        deltaA: -0.2,
        reason: 'The model cited an unavailable source.',
        confidence: 0.85,
        needsConfirmation: false,
        attributionDetails: [{
          category: 'execution_error',
          confidence: 0.8,
          evidenceRefIds: ['execution:not-in-episode'],
        }],
      }),
    });
    // 2026-10-02 契约更新：引用不实的**该条**归因被丢弃，模型评审本体保留
    //（inferenceMethod=model；旧版整份作废降级成 unknown——一个坏 token 丢掉
    // 全部推理结论）。次级归因由确定性兜底回填 insufficient_evidence（detailsFor
    // 的既定回填语义），不再阻断评审。
    expect(rejected.inferenceMethod).toBe('model');
    expect(rejected.review.attributionDetails).toMatchObject([{
      category: 'insufficient_evidence',
      source: 'deterministic',
    }]);
  });

  it('lets deterministic permission facts override model secondary attribution', async () => {
    const inference = await import('../../../../src/main/features/kstar/review-inference');
    const result = await inference.inferKstarReview('user-a', episode({
      r: { status: 'failed', failureKind: 'permission', failureCode: 'permission_denied', producedFiles: [] },
    }), {
      runModel: async () => { throw new Error('must not run for a terminal failure'); },
    });
    expect(result.review.attributionDetails).toMatchObject([{
      category: 'permission_blocked',
      source: 'deterministic',
    }]);
  });
  it('把预测声明的知识与读取回执核对结果带进复盘', async () => {
    const inference = await import('../../../../src/main/features/kstar/review-inference');
    const runModel = vi.fn(async () => JSON.stringify({
      outcome: 'worse_than_expected', attribution: 'knowledge_gap', deltaR: -0.4, deltaA: 0.5,
      reason: 'The rule the forecast declared was never read.', confidence: 0.8, needsConfirmation: false,
    }));
    const forecast = {
      aHat: { plan: ['Apply rule'], expectedTools: ['read_file'], expectedActors: ['commander'] },
      rHat: { summary: 'Rule applied', acceptanceSignals: [], predictedFiles: [] },
      predictedRisks: [],
      knowledge: { basis: 'read' as const, refs: [{ kind: 'ontology' as const, id: 'rule-a' }] },
    };
    const result = await inference.inferKstarReview('user-a', episode(), { forecast, runModel });
    expect(result.review.knowledgeAudit).toMatchObject({ status: 'partial', ontologyMissing: [{ id: 'rule-a' }] });
    const message = JSON.parse(runModel.mock.calls[0][0].message);
    expect(message.knowledgeAudit).toMatchObject({ status: 'partial', ontologyMissing: [{ id: 'rule-a' }] });
    const { auditKstarKnowledge } = await import('../../../../src/main/features/kstar/knowledge-audit');
    expect(auditKstarKnowledge).toHaveBeenLastCalledWith('user-a', ['run-a'], forecast.knowledge,
      expect.objectContaining({ episodeId: 'kse-run-a', conversationId: 'cid-a' }));
    expect(runModel.mock.calls[0][0].systemPrompt).toContain('it is not proof the skill was never read');
    expect(runModel.mock.calls[0][0].systemPrompt).toContain('Semantic version numbers do not automatically match source digests');
    expect(runModel.mock.calls[0][0].systemPrompt).toContain('Known cognition-reuse turns are a subset of the aggregate');
  });

  it('marks a committed forecast without a closing calibration as missing', async () => {
    const inference = await import('../../../../src/main/features/kstar/review-inference');
    const runModel = vi.fn(async () => JSON.stringify({
      outcome: 'unclear',
      attribution: 'unclear',
      deltaR: 'unknown',
      deltaA: 'unknown',
      reason: 'The executor recorded no closing calibration.',
      confidence: 0.5,
      needsConfirmation: false,
    }));
    const forecast = {
      aHat: { plan: ['Apply rule'], expectedTools: ['read_file'], expectedActors: ['commander'] },
      rHat: { summary: 'Rule applied', acceptanceSignals: ['rule applied'], predictedFiles: [] },
      predictedRisks: [],
    };
    await inference.inferKstarReview('user-a', episode({
      r: {
        status: 'completed',
        finalText: 'Applied the rule.',
        producedFiles: ['rule.ts'],
        verification: { source: 'host_close', status: 'unknown', evidence: ['rule file rewritten'], producedFiles: ['rule.ts'] },
      },
    }), { forecast, runModel });

    const message = JSON.parse(runModel.mock.calls[0][0].message);
    expect(message.closingCalibration).toBe('missing');
    expect(runModel.mock.calls[0][0].systemPrompt).toContain('an absent check is not success');
  });

  it('marks a committed forecast with a closing calibration as recorded', async () => {
    const inference = await import('../../../../src/main/features/kstar/review-inference');
    const runModel = vi.fn(async () => JSON.stringify({
      outcome: 'unclear',
      attribution: 'unclear',
      deltaR: 'unknown',
      deltaA: 'unknown',
      reason: 'Calibration recorded.',
      confidence: 0.5,
      needsConfirmation: false,
    }));
    const forecast = {
      aHat: { plan: ['Apply rule'], expectedTools: ['read_file'], expectedActors: ['commander'] },
      rHat: { summary: 'Rule applied', acceptanceSignals: ['rule applied'], predictedFiles: [] },
      predictedRisks: [],
    };
    await inference.inferKstarReview('user-a', episode({
      r: {
        status: 'completed',
        finalText: 'Applied the rule.',
        producedFiles: ['rule.ts'],
        verification: {
          source: 'host_close',
          status: 'unknown',
          evidence: ['rule file rewritten'],
          producedFiles: ['rule.ts'],
          forecastCheck: { verdict: 'met', items: [{ signal: 'rule applied', verdict: 'met' }] },
        },
      },
    }), { forecast, runModel });

    const message = JSON.parse(runModel.mock.calls[0][0].message);
    expect(message.closingCalibration).toBe('recorded');
  });

});
