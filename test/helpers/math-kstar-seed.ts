import type { RecallAbilityAssetRecord } from '../../src/main/features/cognition/asset-types';
import type { BotTaskKstarEnvelopeRecord } from '../../src/main/features/kstar/envelope-types';

export interface MathKstarSeed {
  envelope: BotTaskKstarEnvelopeRecord;
  task: { id: string; aggregateReviewId: string };
  requirement: { id: string };
  episode: { id: string; r: { finalText: string } };
  asset: RecallAbilityAssetRecord;
  forecastId: string;
  injectionReceiptId: string;
  usageReceiptId: string;
}

const FIXED_TIME = '2026-11-21T08:00:00.000Z';
const CONVERSATION_ID = 'cid-math-endpoint';
const TASK_ID = 'task-math-endpoint';
const REQUIREMENT_ID = 'req-math-endpoint';
const TASK_RUN_ID = 'turn-math-endpoint';
const FORECAST_ID = 'forecast-math-endpoint';
const ASSET_ID = 'asset-mistake-closed-interval-endpoint';

/** Seed a realistic high-math BOT single-rail KSTAR envelope + asset + receipts.
 *  The fixture intentionally puts a marker in finalText that must never
 *  cross into the knowledge-agent prompt. */
export async function seedMathKstar(userId: string): Promise<MathKstarSeed> {
  const [envelopes, recallInjection, recallUsage, recallUsageReceipts] = await Promise.all([
    import('../../src/main/features/kstar/envelope-store'),
    import('../../src/main/features/cognition/injection-receipt'),
    import('../../src/main/features/cognition/usage-service'),
    import('../../src/main/features/cognition/asset-usage-receipt'),
  ]);

  const finalText = 'RAW_EPISODE_MARKER：只允许保留复盘摘要，不应进入知识库 prompt。';
  await envelopes.openOrGetBotKstarEnvelope(userId, {
    id: TASK_ID,
    cogseedTaskId: TASK_ID,
    rootRunId: TASK_RUN_ID,
    conversationId: CONVERSATION_ID,
    botId: 'knowledge-agent',
    engineTrack: 'cogseed-native',
    triggerKind: 'interactive',
    learningPolicy: 'allowed',
    openSource: 'forecast_tool',
    title: '闭区间最值练习',
    goalText: '求闭区间最大值和最小值，并说明为什么必须比较端点。',
    legacyTaskId: TASK_ID,
    legacyRequirementId: REQUIREMENT_ID,
  });

  const envelope = await envelopes.updateBotKstarEnvelope(userId, TASK_ID, (cur) => ({
    ...cur,
    phase: 'closed',
    closedAt: FIXED_TIME,
    forecast: {
      forecastId: FORECAST_ID,
      summary: '给出闭区间最大值和最小值。',
      acceptanceSignals: ['比较端点', '比较驻点'],
      plannedAssets: [ASSET_ID],
      frozenAt: FIXED_TIME,
      source: 'model_forecast',
    },
    evidence: {
      ...cur.evidence,
      finalStatus: 'completed',
      finalText,
      producedFiles: [],
      durationMs: 1200,
    },
    userConfirmation: { status: 'missed', decidedAt: FIXED_TIME },
    review: {
      status: 'completed',
      reviewId: `ksr-${TASK_ID}`,
      outcome: 'worse_than_expected',
      attribution: 'rule_gap',
      reason: '只比较驻点漏掉了端点。',
      lesson: '闭区间最值必须比较驻点和端点。',
      expectedResult: '给出闭区间最大值和最小值。',
      actualResult: '漏掉端点比较。',
      confidence: 0.9,
      updatedAt: FIXED_TIME,
    },
  }));

  const asset: RecallAbilityAssetRecord = {
    schemaVersion: 1,
    ownerId: userId,
    id: ASSET_ID,
    candidateId: 'cand-math-endpoint',
    reviewDecisionId: 'rd_mathendpoint1',
    type: 'rule',
    tags: ['mistake-rule'],
    title: '闭区间最值端点检查',
    statement: '闭区间最值必须比较驻点和端点。',
    scope: 'closed-interval-extrema',
    evidenceRefs: [{ kind: 'conversation', subtype: 'session', id: CONVERSATION_ID }],
    status: 'active',
    lifecycleStatus: 'user_confirmed_unverified',
    maturity: 'transfer_validated',
    version: '1',
    applicableWhen: ['closed-interval-extrema', '闭区间最值'],
    createdAt: FIXED_TIME,
    updatedAt: FIXED_TIME,
  };

  await recallInjection.recordInjectionBatch(userId, [{
    taskRunId: TASK_RUN_ID,
    projectionId: 'pin-math-endpoint',
    assetId: ASSET_ID,
    assetVersion: '1',
    boundary: 'real',
    status: 'injected',
    channel: 'runtime',
  }]);
  const [injection] = await recallInjection.listInjectionReceipts(userId, TASK_RUN_ID);
  await recallUsage.recordRecallUsage(userId, {
    assetId: ASSET_ID,
    assetVersion: '1',
    taskRunId: TASK_RUN_ID,
    outcome: 'succeeded',
  });
  const usageReceipt = await recallUsageReceipts.recordAssetUsageReceipt(userId, {
    taskRunId: TASK_RUN_ID,
    projectionId: 'pin-math-endpoint',
    injectionReceiptId: injection.id,
    assetId: ASSET_ID,
    assetVersion: '1',
    status: 'applied',
    evidenceKind: 'agent_action',
    evidenceRefs: [{ kind: 'conversation', subtype: 'session', id: CONVERSATION_ID }],
    boundary: 'real',
  });

  return {
    envelope,
    task: { id: TASK_ID, aggregateReviewId: `ksr-${TASK_ID}` },
    requirement: { id: REQUIREMENT_ID },
    episode: { id: TASK_ID, r: { finalText } },
    asset,
    forecastId: FORECAST_ID,
    injectionReceiptId: injection.id,
    usageReceiptId: usageReceipt.id,
  };
}
