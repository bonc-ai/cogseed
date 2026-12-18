import { describe, expect, it } from 'vitest';

describe('P3-5 Local Sync Intent Classifier, Task-Route Guardrails, and Repeated Correction Miner', () => {
  it('classifies synchronously with zero IO, respects dual thresholds (task/chitchat/abstain), and falls back deterministically on cold-start or flag-off', async () => {
    const {
      DEFAULT_INTENT_WEIGHTS,
      trainLocalIntentClassifier,
      classifyTaskIntent,
    } = await import('../../../../src/main/features/kstar/intent-classifier');
    const { validateRouteProposal } = await import('../../../../src/main/features/kstar/task-route');

    // Cold-start fallback when flag is off or weights are missing
    const flagOff = classifyTaskIntent('帮我生成本周版本发布回滚清单', { p3Flags: { localIntentRouter: false } });
    expect(flagOff.intent).toBe('abstain');
    expect(flagOff.coldStartFallback).toBe(true);
    expect(flagOff.reason).toBe('flag_disabled');

    const noWeights = classifyTaskIntent('帮我生成本周版本发布回滚清单', {
      model: DEFAULT_INTENT_WEIGHTS,
      p3Flags: { localIntentRouter: true },
    });
    expect(noWeights.intent).toBe('abstain');
    expect(noWeights.coldStartFallback).toBe(true);
    expect(noWeights.reason).toBe('no_weights');

    // Train deterministic logistic weights in-memory (no IO / no network)
    const examples = [
      { text: '请帮我重构登录鉴权模块并运行全部单测', label: 'task' as const },
      { text: '排查数据库慢查询并导出性能对比报告', label: 'task' as const },
      { text: '修复构建脚本中的路径错误并提交补丁', label: 'task' as const },
      { text: '整理本周项目需求清单与交付排期表格', label: 'task' as const },
      { text: '生成客户端发布包并验证签名状态', label: 'task' as const },
      { text: '你好呀，今天心情怎么样', label: 'chitchat' as const },
      { text: '哈哈真有意思，谢谢你陪我聊天', label: 'chitchat' as const },
      { text: '早安，祝你今天一切顺利', label: 'chitchat' as const },
      { text: '晚上吃点什么好呢随便聊聊', label: 'chitchat' as const },
      { text: '好的知道了，回头再聊吧', label: 'chitchat' as const },
    ];
    const trained = trainLocalIntentClassifier(examples, {
      epochs: 180,
      learningRate: 1.5,
      highThreshold: 0.72,
      lowThreshold: 0.28,
    });

    const taskRes = classifyTaskIntent('请排查鉴权脚本错误并修复交付清单', {
      model: trained,
      p3Flags: { localIntentRouter: true },
    });
    expect(taskRes).not.toBeInstanceOf(Promise);
    expect(taskRes.intent).toBe('task');
    expect(taskRes.score).toBeGreaterThanOrEqual(0.72);

    const chatRes = classifyTaskIntent('哈哈早安呀今天真不错谢谢你', {
      model: trained,
      p3Flags: { localIntentRouter: true },
    });
    expect(chatRes.intent).toBe('chitchat');
    expect(chatRes.score).toBeLessThanOrEqual(0.28);

    // Grey-zone input abstains instead of forcing an uncertain label
    const greyRes = classifyTaskIntent('嗯嗯这个嘛', {
      model: trained,
      highThreshold: 0.99,
      lowThreshold: 0.01,
      p3Flags: { localIntentRouter: true },
    });
    expect(greyRes.intent).toBe('abstain');
    expect(greyRes.reason).toBe('grey_zone_abstain');

    // Deterministic task-route guardrails ALWAYS win over any chitchat classification or lightweight proposal:
    // 1. TASK_INDICATING_TOOLS
    const byTool = validateRouteProposal({
      proposal: { kind: 'lightweight' },
      entry: 'commander_text',
      userText: '哈哈早安呀谢谢你',
      toolCalls: ['bash'],
      p3Flags: { localIntentRouter: true },
      intentModel: trained,
    });
    expect(byTool).toEqual({ kind: 'task', corrected: true, reason: 'tool_call_requires_task' });

    // 2. Attachments
    const byAttach = validateRouteProposal({
      proposal: { kind: 'lightweight' },
      entry: 'commander_text',
      userText: '哈哈早安呀谢谢你',
      attachmentKinds: ['pdf'],
      p3Flags: { localIntentRouter: true },
      intentModel: trained,
    });
    expect(byAttach).toEqual({ kind: 'task', corrected: true, reason: 'attachment_requires_task' });

    // 3. Multi-step text
    const byMultiStep = validateRouteProposal({
      proposal: { kind: 'lightweight' },
      entry: 'commander_text',
      userText: '先查表，然后再帮我汇总输出',
      p3Flags: { localIntentRouter: true },
      intentModel: trained,
    });
    expect(byMultiStep).toEqual({ kind: 'task', corrected: true, reason: 'multi_step_text_requires_task' });

    // 4. Pure conversational turn accepted as lightweight via local classifier when enabled
    const byLocalChat = validateRouteProposal({
      proposal: null,
      entry: 'commander_text',
      userText: '哈哈早安呀今天真不错谢谢你',
      p3Flags: { localIntentRouter: true },
      intentModel: trained,
      intentThresholds: { highThreshold: 0.72, lowThreshold: 0.28 },
    });
    expect(byLocalChat).toEqual({ kind: 'lightweight', corrected: false, reason: 'local_intent_chitchat' });
  });

  it('mines repeated cross-session user corrections, suppresses one-off transient chatter, and boosts create work orders in selectSemanticCreateOrders', async () => {
    const {
      mineRepeatedCorrections,
      rankCreateOrdersByInfoGain,
    } = await import('../../../../src/main/features/cognition/scan/correction-miner');
    const { selectSemanticCreateOrders } = await import('../../../../src/main/features/cognition/scan/semantic');

    const conversations = [
      { id: 'c-transient', title: '临时查询', messages: ['就这一次，帮我查一下今天上海天气'] },
      { id: 'c-single', title: '普通讨论', messages: ['聊一下周末去哪玩'] },
      { id: 'c-recur-1', title: '日报格式纠偏1', messages: ['以后日报统一用 Markdown 表格并标注风险项'] },
      { id: 'c-recur-2', title: '日报格式纠偏2', messages: ['记住不要再写纯文本，日报必须用 Markdown 表格且标明风险项'] },
    ];

    const mining = mineRepeatedCorrections(conversations);
    expect(mining.suppressedConversationIds.has('c-transient')).toBe(true);
    expect(mining.boostedConversationIds.has('c-recur-1')).toBe(true);
    expect(mining.boostedConversationIds.has('c-recur-2')).toBe(true);

    const makeOrder = (cid: string) => ({
      id: `cwo-${cid}`,
      asset: null,
      conclusion: 'no_change' as const,
      reason: 'conversation_pending_semantic_extraction',
      evidence: { conversationIds: [cid], reviewIds: [], usageReceiptIds: [], structuralIssueKeys: [] },
      at: '2026-12-14T00:00:00.000Z',
    });

    const orders = [makeOrder('c-transient'), makeOrder('c-single'), makeOrder('c-recur-1')];
    const ranked = rankCreateOrdersByInfoGain(orders, conversations);
    expect(ranked.some((o) => o.evidence.conversationIds.includes('c-transient'))).toBe(false);
    expect(ranked[0].evidence.conversationIds).toEqual(['c-recur-1']);

    // Flag ON vs OFF in selectSemanticCreateOrders
    const basePicked = selectSemanticCreateOrders(orders, 1, undefined, {
      p3Flags: { localIntentRouter: false },
      conversations,
    });
    expect(basePicked[0].evidence.conversationIds).toEqual(['c-transient']);

    const p3Picked = selectSemanticCreateOrders(orders, 1, undefined, {
      p3Flags: { localIntentRouter: true },
      conversations,
    });
    expect(p3Picked[0].evidence.conversationIds).toEqual(['c-recur-1']);
  });
});
