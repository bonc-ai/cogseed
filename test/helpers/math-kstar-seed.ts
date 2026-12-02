import type { RecallAbilityAssetRecord } from '../../src/main/features/recall/candidate-service';
import type { KstarEpisodeRecord } from '../../src/main/features/kstar/types';
import type { KstarRequirementRecord } from '../../src/main/features/kstar/requirement-types';
import type { KstarTaskRecord } from '../../src/main/features/kstar/requirement-types';

export interface MathKstarSeed {
  task: KstarTaskRecord;
  requirement: KstarRequirementRecord;
  episode: KstarEpisodeRecord;
  asset: RecallAbilityAssetRecord;
  projectionId: string;
  forecastId: string;
  injectionReceiptId: string;
  usageReceiptId: string;
}

const FIXED_TIME = '2026-11-21T08:00:00.000Z';
const CONVERSATION_ID = 'cid-math-endpoint';
const TASK_RUN_ID = 'turn-math-endpoint';
const PROJECTION_ID = 'proj-math-endpoint';
const FORECAST_ID = 'forecast-math-endpoint';
const EPISODE_ID = 'episode-math-endpoint';
const ASSET_ID = 'asset-mistake-closed-interval-endpoint';

/** Seed a realistic high-math KSTAR chain through production stores.
 *  The fixture intentionally puts a marker in episode finalText that must never
 *  cross into the knowledge-agent prompt. */
export async function seedMathKstar(userId: string): Promise<MathKstarSeed> {
  const [requirements, episodes, reviews, improvements, recallStore, worldModel, recall] = await Promise.all([
    import('../../src/main/features/kstar/requirement-store'),
    import('../../src/main/features/kstar/episode-store'),
    import('../../src/main/features/kstar/review-service'),
    import('../../src/main/features/kstar/improvement-outcome'),
    import('../../src/main/features/recall/store'),
    import('../../src/main/features/recall/world-model'),
    import('../../src/main/features/recall'),
  ]);
  const { seedStoredAbilityAsset } = await import('./stored-ability-asset');

  const task = requirements.createKstarTaskRecord(userId, {
    conversationId: CONVERSATION_ID,
    title: '闭区间最值练习',
  });
  const requirement = requirements.createKstarRequirementRecord(userId, {
    taskId: task.id,
    conversationId: CONVERSATION_ID,
    userMessageIds: ['msg-math-endpoint'],
    title: '求闭区间最大值和最小值',
    goalText: '求闭区间最大值和最小值，并说明为什么必须比较端点。',
    rHat: {
      summary: '正确比较驻点和端点，得到全局最值。',
      acceptanceSignals: ['列出驻点', '比较端点', '给出最大值和最小值'],
      source: 'user_message',
      confidence: 0.95,
    },
  });

  await recallStore.writeRecallJsonRecord(userId, 'projections', PROJECTION_ID, {
    schemaVersion: 2,
    ownerId: userId,
    id: PROJECTION_ID,
    taskRunId: TASK_RUN_ID,
    purpose: requirement.goalText,
    authorization: 'user_confirmed',
    assetIds: [ASSET_ID],
    assetVersions: { [ASSET_ID]: '1' },
    sourceRefs: [],
    omittedRefs: [],
    status: 'confirmed',
    createdAt: FIXED_TIME,
    confirmedAt: FIXED_TIME,
  });

  await worldModel.saveWorldModelForecast(userId, {
    schemaVersion: 1,
    ownerId: userId,
    id: FORECAST_ID,
    taskRunId: TASK_RUN_ID,
    requirementId: requirement.id,
    projectionId: PROJECTION_ID,
    projectionConfirmedAt: FIXED_TIME,
    assetVersions: { [ASSET_ID]: '1' },
    ruleRefs: ['rule:closed-interval-extrema-method:1'],
    snapshotId: 'snapshot-math-endpoint',
    provenanceComplete: true,
    input: {
      k: {
        projectionId: PROJECTION_ID,
        abilityAssetRefs: [ASSET_ID],
        abilityAssets: [],
        assetVersions: { [ASSET_ID]: '1' },
        rules: [],
      },
      s: { snapshotId: 'snapshot-math-endpoint', conversationSummary: requirement.goalText },
      t: { userGoal: requirement.goalText, constraints: ['闭区间'] },
    },
    forecast: {
      aHat: {
        plan: ['求驻点', '计算端点和驻点函数值', '比较后给出最值'],
        expectedTools: [],
        expectedActors: ['knowledge-agent'],
      },
      rHat: {
        summary: '给出闭区间最大值和最小值。',
        acceptanceSignals: ['比较端点', '比较驻点'],
        predictedFiles: [],
      },
      predictedRisks: [{
        ruleId: 'rule-endpoint-comparison',
        cause: '只比较驻点，忘记端点',
        effect: '可能漏掉端点处的最大值或最小值',
        mitigation: '闭区间最值必须比较驻点和端点。',
        severity: 'high',
        deltaR: -0.3,
      }],
      forecastConfidence: 0.88,
    },
    createdAt: FIXED_TIME,
  } as any);

  const episode: KstarEpisodeRecord = {
    schemaVersion: 1,
    ownerId: userId,
    id: EPISODE_ID,
    sessionId: CONVERSATION_ID,
    taskRunId: TASK_RUN_ID,
    taskId: task.id,
    requirementId: requirement.id,
    projectionId: PROJECTION_ID,
    forecastId: FORECAST_ID,
    k: {
      memoryRefs: [],
      contextRefs: [PROJECTION_ID],
      abilityAssetRefs: [ASSET_ID],
      abilityAssetVersions: { [ASSET_ID]: '1' },
      promptContextSummary: '已注入端点比较经验。',
    },
    s: { conversationSummary: '闭区间最值练习' },
    t: {
      userGoal: requirement.goalText,
      normalizedTask: requirement.title,
      constraints: ['闭区间'],
    },
    a: {
      toolCalls: [],
      agentActions: [{ action: 'compare_endpoints', status: 'ok', summary: '比较了驻点和端点。' }],
      forecastRefs: [FORECAST_ID],
    },
    r: {
      status: 'completed',
      finalText: 'RAW_EPISODE_MARKER：只允许保留复盘摘要，不应进入知识库 prompt。',
      producedFiles: [],
    },
    evidenceRefs: [{ kind: 'execution', id: EPISODE_ID }],
    createdAt: FIXED_TIME,
    updatedAt: FIXED_TIME,
  };
  await episodes.writeKstarEpisode(userId, episode);

  const review = await reviews.saveKstarReview(userId, episode, {
    expectedResult: '比较驻点和端点后给出最值。',
    actualResult: '第一次作答只比较了驻点，复盘后补上了端点比较。',
    deltaR: -0.2,
    deltaA: 0.2,
    outcome: 'worse_than_expected',
    attribution: 'rule_gap',
    reason: '缺少“端点必须纳入比较”的稳定规则。',
    confidence: 0.92,
    reviewState: 'confirmed',
    inferenceMethod: 'user',
    reviewStatus: 'confirmed',
    confirmedAt: FIXED_TIME,
    lesson: '闭区间最值必须比较驻点和端点。',
    evidenceRefs: episode.evidenceRefs,
  });

  const asset = await seedStoredAbilityAsset(userId, {
    schemaVersion: 2,
    ownerId: userId,
    id: ASSET_ID,
    candidateId: 'candidate-math-endpoint',
    reviewDecisionId: 'rd_math_endpoint',
    type: 'rule',
    title: '闭区间最值易错点',
    statement: '闭区间最值必须比较驻点和端点。',
    value: '先求驻点并计算函数值，再比较全部端点和驻点。',
    evidenceRefs: [{ kind: 'asset', id: task.id, taxonomyVersion: 2 }],
    tags: ['闭区间', '最值', '端点', '错因'],
    scope: 'global',
    status: 'active',
    lifecycleStatus: 'user_confirmed_unverified',
    maturity: 'bud',
    version: '1',
    createdAt: FIXED_TIME,
    updatedAt: FIXED_TIME,
  }, {
    actor: 'user',
    reason: '高数 KSTAR seed',
  });

  const injection = await recall.recordInjectionReceipt(userId, {
    taskRunId: TASK_RUN_ID,
    projectionId: PROJECTION_ID,
    assetId: ASSET_ID,
    assetVersion: '1',
    boundary: 'test-double',
    status: 'injected',
    channel: 'projection',
  });
  const usage = await recall.recordRecallUsage(userId, {
    assetId: ASSET_ID,
    assetVersion: '1',
    taskRunId: TASK_RUN_ID,
    boundary: 'test-double',
    outcome: 'injected',
  });
  const usageReceipt = await import('../../src/main/features/recall/asset-usage-receipt').then(module => (
    module.recordAssetUsageReceipt(userId, {
      taskRunId: TASK_RUN_ID,
      projectionId: PROJECTION_ID,
      assetId: ASSET_ID,
      assetVersion: '1',
      injectionReceiptId: injection.id,
      status: 'applied',
      evidenceRefs: [{ kind: 'conversation', id: CONVERSATION_ID, taxonomyVersion: 2 }],
      evidenceKind: 'agent_action',
      boundary: 'test-double',
    })
  ));

  await improvements.recordKstarImprovementOutcome(userId, {
    episodeId: EPISODE_ID,
    reviewId: review.id,
    requirementId: requirement.id,
    taskId: task.id,
    conversationId: CONVERSATION_ID,
    conclusion: 'no_update',
    reason: '已生成用户确认的端点比较规则，本轮无需重复提案。',
    evidenceRefs: episode.evidenceRefs,
    adoptedAssetRefs: [{
      assetId: asset.id,
      assetVersion: '1',
      usageReceiptId: usageReceipt.id,
    }],
  });

  const closedRequirement = await requirements.replaceKstarRequirement(userId, {
    ...requirement,
    workspaceId: 'space-math',
    status: 'closed',
    episodeIds: [EPISODE_ID],
    projectionId: PROJECTION_ID,
    projectionIds: [PROJECTION_ID],
    forecastId: FORECAST_ID,
    forecastStatus: 'committed',
    completionEvidence: {
      finalStatus: 'completed',
      finalText: '已比较驻点和端点。',
      producedFiles: [],
      acceptanceEvidence: ['列出了驻点', '比较了端点'],
      closeReason: 'model_finish',
    },
    prmReview: {
      expectedResult: '比较驻点和端点后给出最值。',
      actualResult: '第一次作答遗漏端点，复盘后补上。',
      scores: { accuracy: 0.5, completeness: 0.5, usefulness: 0.8, clarity: 0.8 },
      weightedScore: 0.62,
      deltaR: -0.2,
      deltaA: 0.2,
      outcome: 'worse_than_expected',
      attribution: 'rule_gap',
      reason: review.reason,
      confidence: 0.92,
      evidenceRefs: episode.evidenceRefs,
      source: 'user_feedback',
    },
    aar: {
      keep: ['列出驻点', '计算端点函数值'],
      change: ['比较前遗漏端点'],
      lesson: '闭区间最值必须比较驻点和端点。',
      candidateSeed: asset.id,
      evidenceRefs: episode.evidenceRefs,
    },
    closedAt: FIXED_TIME,
    updatedAt: FIXED_TIME,
  });
  const closedTask = await requirements.replaceKstarTask(userId, {
    ...task,
    workspaceId: 'space-math',
    status: 'closed',
    requirementIds: [closedRequirement.id],
    currentRequirementId: closedRequirement.id,
    closeReason: 'model_finish',
    aggregateReviewId: review.id,
    updatedAt: FIXED_TIME,
  });

  return {
    task: closedTask,
    requirement: closedRequirement,
    episode,
    asset,
    projectionId: PROJECTION_ID,
    forecastId: FORECAST_ID,
    injectionReceiptId: injection.id,
    usageReceiptId: usageReceipt.id,
  };
}
