/**
 * BOT-native KSTAR architecture contract tests:
 *   1. Single task ledger (`BotTaskKstarEnvelope`) anchored on task/run id + write-once forecast.
 *   2. Engine-agnostic `BotKstarHarness`:
 *      - Casual Q&A stays zero-overhead (no envelope written).
 *      - `learningPolicy: 'denied'` hard-blocks envelope creation & review.
 *      - Interactive `onForecast` opens + freezes `R_hat` in one step.
 *      - Interactive `beforeTool` auto-escalates on substantive tools.
 *      - Routine / Delegated auto-opens in `beforeTurn` on Worker track.
 *   3. Bot-scoped ontology rules (`> 适用：bot=<botId>`) isolate across BOTs.
 *   4. Async BOT review & inline confirmation (`confirmBotEnvelopeReview`) route
 *      proposals strictly to pending human approval (`status: 'pending_review'`)
 *      with Bot/Space/Trigger/Evidence-grade attribution.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

let root: string;
let previousWs: string | undefined;
const UID = 'user-bot-kstar-arch';

beforeEach(() => {
  vi.resetModules();
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'cogseed-bot-kstar-'));
  previousWs = process.env.COGSEED_WORKSPACE_ROOT;
  process.env.COGSEED_WORKSPACE_ROOT = root;
});

afterEach(async () => {
  await (await import('../../../helpers/drain-main-runtime')).drainMainRuntimeForTest(UID).catch(() => undefined);
  if (previousWs === undefined) delete process.env.COGSEED_WORKSPACE_ROOT;
  else process.env.COGSEED_WORKSPACE_ROOT = previousWs;
  fs.rmSync(root, { recursive: true, force: true });
});

describe('BOT-native KSTAR architecture contracts', () => {
  it('keeps casual interactive turns zero-overhead and blocks learning-denied turns', async () => {
    const { createBotKstarHarness } = await import('../../../../src/main/features/kstar/bot-kstar-harness');
    const { readBotKstarEnvelope } = await import('../../../../src/main/features/kstar/envelope-store');

    const casual = createBotKstarHarness({
      userId: UID,
      envelopeId: 'run-casual-1',
      botId: 'bot-alpha',
      conversationId: 'conv-1',
      engineTrack: 'group-chat',
      triggerKind: 'interactive',
      learningPolicy: 'allowed',
      goalText: '你好，今天天气怎么样？',
    });
    expect(await casual.beforeTurn()).toBeNull();
    expect(casual.isOpen()).toBe(false);
    expect(await casual.afterTurn({ finalStatus: 'completed', finalText: '你好！', skipAsyncReview: true })).toBeNull();
    expect(await readBotKstarEnvelope(UID, 'run-casual-1')).toBeNull();

    const denied = createBotKstarHarness({
      userId: UID,
      envelopeId: 'cogseed-task-denied',
      botId: 'bot-alpha',
      conversationId: 'conv-service',
      engineTrack: 'cogseed-native',
      triggerKind: 'routine',
      learningPolicy: 'denied',
      learningDeniedReason: 'reception_turn',
      goalText: '对外接待回复',
    });
    expect(await denied.beforeTurn()).toBeNull();
    expect(await denied.beforeTool('write_file')).toEqual({ escalated: false, open: false });
    expect(await denied.afterTurn({ finalStatus: 'completed', producedFiles: ['/tmp/a.md'], skipAsyncReview: true })).toBeNull();
    expect(await readBotKstarEnvelope(UID, 'cogseed-task-denied')).toBeNull();
  });

  it('auto-opens Routine tasks in beforeTurn and preserves write-once frozen forecast', async () => {
    const { createBotKstarHarness } = await import('../../../../src/main/features/kstar/bot-kstar-harness');
    const { readBotKstarEnvelope } = await import('../../../../src/main/features/kstar/envelope-store');

    const routine = createBotKstarHarness({
      userId: UID,
      envelopeId: 'cogseed-task-routine-1',
      cogseedTaskId: 'cogseed-task-routine-1',
      botId: 'bot-daily',
      spaceId: 'space-eng',
      conversationId: 'conv-routine-1',
      engineTrack: 'cogseed-native',
      triggerKind: 'routine',
      learningPolicy: 'allowed',
      goalText: '每天早 9 点汇总研发进度并产出日报',
    });

    const opened = await routine.beforeTurn();
    expect(opened?.openSource).toBe('before_turn_auto');
    expect(opened?.triggerKind).toBe('routine');
    expect(opened?.botId).toBe('bot-daily');
    expect(opened?.spaceId).toBe('space-eng');
    const originalFrozenAt = opened?.forecast?.frozenAt;

    // A later forecast call cannot overwrite an already-frozen R_hat.
    await routine.onForecast({ summary: 'attempt overwrite', acceptanceSignals: ['late'] });
    routine.afterTool({ id: 't1', name: 'write_file', status: 'ok', writtenPath: '/ws/daily.md' });
    const closed = await routine.afterTurn({
      finalStatus: 'completed',
      finalText: '已生成日报',
      producedFiles: ['/ws/daily.md'],
      skipAsyncReview: true,
    });

    expect(closed?.envelope.phase).toBe('closed');
    expect(closed?.envelope.terminalVerdict?.verdict).toBe('met');
    expect(closed?.inlineConfirm).toBeUndefined(); // Routines skip chat inline confirmation bar.
    const stored = await readBotKstarEnvelope(UID, 'cogseed-task-routine-1');
    expect(stored?.forecast?.frozenAt).toBe(originalFrozenAt);
    expect(stored?.evidence.producedFiles).toContain('/ws/daily.md');
  });

  it('auto-escalates interactive BOT turns on substantive beforeTool and emits inline confirm', async () => {
    const { createBotKstarHarness } = await import('../../../../src/main/features/kstar/bot-kstar-harness');
    const { readBotKstarEnvelope } = await import('../../../../src/main/features/kstar/envelope-store');

    const interactive = createBotKstarHarness({
      userId: UID,
      envelopeId: 'run-bot-interactive-1',
      rootRunId: 'run-bot-interactive-1',
      botId: 'bot-writer',
      conversationId: 'conv-chat-1',
      engineTrack: 'group-chat',
      triggerKind: 'interactive',
      learningPolicy: 'allowed',
      goalText: '把会议纪要整理成正式发布稿并保存',
    });

    expect(await interactive.beforeTurn()).toBeNull();
    // Non-substantive read-only tools and pre-task ontology queries must not prematurely escalate.
    expect(await interactive.beforeTool('read_file')).toEqual({ escalated: false, open: false });
    expect(await interactive.beforeTool('cognition_ontology_query')).toEqual({ escalated: false, open: false });
    // Substantive write tool escalates automatically with host_auto placeholder.
    expect(await interactive.beforeTool('write_file')).toEqual({ escalated: true, open: true });
    // A subsequent explicit model_forecast upgrades host_auto (once).
    await interactive.onForecast({
      summary: '整理发布稿并保存 release.md',
      acceptanceSignals: ['release.md 落盘可读'],
    });
    interactive.afterTool({ id: 't2', name: 'write_file', status: 'ok', writtenPath: '/ws/release.md' });

    const closed = await interactive.afterTurn({
      finalStatus: 'completed',
      finalText: '已整理并保存到 /ws/release.md',
      producedFiles: ['/ws/release.md'],
      skipAsyncReview: true,
    });
    expect(closed?.inlineConfirm).toMatchObject({
      envelopeId: 'run-bot-interactive-1',
      botId: 'bot-writer',
      verdict: 'met',
      status: 'pending',
    });
    const stored = await readBotKstarEnvelope(UID, 'run-bot-interactive-1');
    expect(stored?.openSource).toBe('forecast_tool');
    expect(stored?.forecast?.source).toBe('model_forecast');
    expect(stored?.forecast?.acceptanceSignals).toEqual(['release.md 落盘可读']);
    expect(stored?.userConfirmation?.status).toBe('pending');
  });

  it('evaluates > 适用：bot=<botId> rules strictly for the matching BOT', async () => {
    const { evaluateBotRuleCondition } = await import('../../../../src/main/features/cognition/ontology-md/standing');

    expect(evaluateBotRuleCondition('bot=bot-daily', 'bot-daily')).toEqual({
      visible: true,
      effectiveCondition: '',
      botScoped: true,
    });
    expect(evaluateBotRuleCondition('bot=bot-daily', 'bot-other')).toEqual({
      visible: false,
      effectiveCondition: '',
      botScoped: true,
    });
    expect(evaluateBotRuleCondition('bot=bot-daily; 发版前核查', 'bot-daily')).toEqual({
      visible: true,
      effectiveCondition: '发版前核查',
      botScoped: true,
    });
    expect(evaluateBotRuleCondition('制作对外演示 PPT 时', 'bot-other')).toEqual({
      visible: true,
      effectiveCondition: '制作对外演示 PPT 时',
      botScoped: false,
    });
  });

  it('keeps BOT rules scoped on task reads, full document expansion and runtime receipt reuse', async () => {
    const { createOntologyMd, mutateOntologyMd } = await import('../../../../src/main/features/cognition/ontology-md/store');
    const { readTaskRuleDigest } = await import('../../../../src/main/features/cognition/ontology-md/task-rule-digest');
    const { readOntologyMdRecord, queryOntologyMdInventory, queryOntologyMdByTopicHybrid, runOntologyMdTaskQuery } =
      await import('../../../../src/main/features/cognition/ontology-md/query');
    const { currentRuntimeOntologyMdResult, verifyRuntimeOntologyMdReceipt } =
      await import('../../../../src/main/features/cogseed_backend/cognition-query-host-adapter');
    await createOntologyMd(UID, { id: 'personal', title: '发布规范', scope: 'personal', access: 'task' });
    await mutateOntologyMd(UID, 'personal', { kind: 'upsertRule', title: '发布说明', body: '列出新增功能' });
    const title = '发布说明必须包含灰度回滚步骤';
    const doc = await mutateOntologyMd(UID, 'personal', {
      kind: 'upsertRule', title, condition: 'bot=bot-release; 撰写发布说明时', body: '列出回滚触发条件和操作步骤',
    });
    const recordId = `md-rule:personal:${doc.parsed.rules.find(rule => rule.title === title)!.anchorId}`;
    const scope = { userId: UID, taskId: 'release', taskText: '发布说明', childTask: false, allowedSkillIds: [], agentId: 'bot-release' };
    const input = { query: recordId };
    const receipt = await currentRuntimeOntologyMdResult(input, scope);
    expect(receipt?.rules).toMatchObject([{ title }]);
    expect(await verifyRuntimeOntologyMdReceipt(input, scope, receipt)).toBe(true);
    for (const agentId of ['bot-other', undefined]) {
      const context = { agentId };
      const goal = '发布说明';
      const digest = await readTaskRuleDigest(UID, { goal, context });
      expect.soft(digest.rules.map(rule => rule.name)).toEqual([goal]);
      expect.soft(readOntologyMdRecord(UID, recordId, { context })).toBeNull();
      const markdown = readOntologyMdRecord(UID, 'md:personal', { context })?.markdown;
      expect(markdown).toContain('列出新增功能');
      expect.soft(markdown).not.toContain('回滚');
      expect.soft(JSON.stringify(queryOntologyMdInventory(UID, { scope: { context } }))).not.toContain(title);
      const topic = await queryOntologyMdByTopicHybrid(UID, { query: goal, context, useDefaultEmbedder: false });
      expect.soft(JSON.stringify(topic)).not.toContain(title);
      const task = runOntologyMdTaskQuery({ userId: UID, query: goal, context, at: '2026-12-29' });
      expect.soft(task.rules.map(rule => rule.name)).toEqual([goal]);
      const other = { ...scope, agentId };
      expect.soft((await currentRuntimeOntologyMdResult(input, other))?.rules).toEqual([]);
      expect.soft(await verifyRuntimeOntologyMdReceipt(input, other, receipt)).toBe(false);
    }
    expect(readOntologyMdRecord(UID, recordId, { context: scope })).toMatchObject({ title });
    expect(readOntologyMdRecord(UID, 'md:personal', { allowOwnerOnly: true })?.markdown).toBe(doc.raw);
  });

  it('links nightly BOT proposals once and clears the live queue without rewriting the run receipt', async () => {
    (await import('../../../../src/main/features/users')).activateUser(UID);
    const { createOntologyMd } = await import('../../../../src/main/features/cognition/ontology-md/store');
    const { resolveCognitionScanProposal } = await import('../../../../src/main/features/cognition/scan/proposals');
    const { createBotKstarHarness } = await import('../../../../src/main/features/kstar/bot-kstar-harness');
    const { runNightlyEvolution, readNightlyRun, readNightlyStatus } = await import('../../../../src/main/features/kstar/nightly-evolution');
    const { readTaskRuleDigest } = await import('../../../../src/main/features/cognition/ontology-md/task-rule-digest');
    await createOntologyMd(UID, { id: 'personal', title: '发布规范', scope: 'personal', access: 'task' });
    const botId = 'bot-release';
    const goal = '版本发布说明';
    const harness = createBotKstarHarness({
      userId: UID, envelopeId: 'nightly-release', botId, engineTrack: 'cogseed-native',
      triggerKind: 'routine', learningPolicy: 'allowed', goalText: goal,
    });
    await harness.beforeTurn();
    await harness.afterTurn({ finalStatus: 'failed', failureCode: 'missing_rollback', skipAsyncReview: true });
    const run = await runNightlyEvolution(UID, 'manual', {
      runModel: async () => JSON.stringify({
        outcome: 'worse_than_expected', attribution: 'rule_gap', attributionScope: 'bot',
        reason: '发布说明缺少回滚条件', confidence: 0.95,
        proposal: {
          kind: 'ontology_rule', title: '版本发布说明的回滚检查', condition: '撰写发布说明时',
          body: '必须列出回滚条件', summary: '补充回滚检查',
        },
      }),
    });
    const before = await readNightlyStatus(UID);
    expect(run.counts.pending).toBe(1);
    expect(before.lastRun?.counts.pending).toBe(1);
    const ids = before.lastRun?.items[0].candidateIds;
    expect(ids).toHaveLength(1);
    const read = (agentId: string) => readTaskRuleDigest(UID, { goal, context: { agentId } });
    expect((await read(botId)).rules).toEqual([]);
    expect((await resolveCognitionScanProposal(UID, ids![0], 'approve')).status).toBe('applied');
    const after = await readNightlyStatus(UID);
    expect(after.lastRun?.counts).toMatchObject({ pending: 0, awaiting: 0, candidates: 1 });
    expect(after.recentRuns[0].counts.pending).toBe(0);
    expect(after.lastRun?.items[0]).toMatchObject({ outcome: 'applied', candidateIds: [] });
    expect((await readNightlyRun(UID, run.runId))?.items[0]).toMatchObject({ outcome: 'awaiting_confirmation', candidateIds: ids });
    expect((await read(botId)).rules).toMatchObject([{ requirement: '必须列出回滚条件' }]);
    expect((await read('bot-other')).rules).toEqual([]);
  });

  it('runs async BOT review, routes bot-scoped proposals to pending_review, and applies cleanly on human approval with Bot isolation', async () => {
    (await import('../../../../src/main/features/users')).initActiveUser({ defaultLocalId: UID });
    const { createOntologyMd, readOntologyMd } = await import('../../../../src/main/features/cognition/ontology-md/store');
    const { selectStandingOntologyMd } = await import('../../../../src/main/features/cognition/ontology-md/standing');
    const { selectOntologyMdRulePointers } = await import('../../../../src/main/features/cognition/ontology-md/rule-pointers');
    const { listCognitionScanProposals } = await import('../../../../src/main/features/cognition/scan/store');
    const { resolveCognitionScanProposal } = await import('../../../../src/main/features/cognition/scan/proposals');
    const { createBotKstarHarness } = await import('../../../../src/main/features/kstar/bot-kstar-harness');
    const { confirmBotEnvelopeReview, runBotEnvelopeReview } = await import('../../../../src/main/features/kstar/bot-kstar-review');
    const { readBotKstarEnvelope } = await import('../../../../src/main/features/kstar/envelope-store');

    await createOntologyMd(UID, {
      id: 'personal',
      title: '个人本体',
      description: '测试本体',
      scope: 'personal',
      access: 'task',
    });

    const harness = createBotKstarHarness({
      userId: UID,
      envelopeId: 'cogseed-task-review-1',
      cogseedTaskId: 'cogseed-task-review-1',
      parentEnvelopeId: 'cogseed-task-parent-1',
      botId: 'bot-release',
      spaceId: 'space-prod',
      conversationId: 'conv-rel-1',
      engineTrack: 'group-chat',
      triggerKind: 'interactive',
      learningPolicy: 'allowed',
      goalText: '准备本周发布说明',
    });
    await harness.onForecast({
      summary: '输出包含风险项与回滚方案的发布说明',
      acceptanceSignals: ['包含回滚方案'],
    });
    harness.afterTool({ id: 'w1', name: 'write_file', status: 'ok', writtenPath: '/ws/notes.md' });
    await harness.afterTurn({
      finalStatus: 'completed',
      finalText: '已写入发布说明',
      producedFiles: ['/ws/notes.md'],
      skipAsyncReview: true,
    });

    const confirmed = await confirmBotEnvelopeReview(UID, {
      envelopeId: 'cogseed-task-review-1',
      verdict: 'missed',
      note: '漏掉了灰度回滚步骤',
    });
    expect(confirmed.userConfirmation?.status).toBe('missed');
    expect(confirmed.evidence.userCorrections).toContain('漏掉了灰度回滚步骤');

    const review = await runBotEnvelopeReview(UID, 'cogseed-task-review-1', {
      manual: true,
      runModel: async () => JSON.stringify({
        outcome: 'worse_than_expected',
        attribution: 'rule_gap',
        attributionScope: 'bot',
        reason: '用户指出发布说明漏掉了灰度回滚步骤。',
        lesson: '发布助手每次产出发布说明都必须附带灰度回滚清单。',
        confidence: 0.92,
        proposal: {
          kind: 'ontology_rule',
          title: '发布说明必须包含灰度回滚步骤',
          condition: '撰写版本发布说明时',
          body: '每次生成版本发布说明时，必须在末尾单列灰度回滚触发条件与操作步骤。',
          summary: '为发布助手补充灰度回滚检查规则',
        },
      }),
    });

    expect(review?.status).toBe('completed');
    expect(review?.evidenceGrade).toBe('hard');
    expect(review?.attributionScope).toBe('bot');

    const proposals = await listCognitionScanProposals(UID);
    expect(proposals).toHaveLength(1);
    expect(proposals[0].status).toBe('pending_review');
    expect(proposals[0].sourceBotId).toBe('bot-release');
    expect(proposals[0].sourceSpaceId).toBe('space-prod');
    expect(proposals[0].sourceEnvelopeId).toBe('cogseed-task-review-1');
    expect(proposals[0].evidenceGrade).toBe('hard');
    expect(proposals[0].ontologyMdPatch?.mutation).toMatchObject({
      kind: 'upsertRule',
      title: '发布说明必须包含灰度回滚步骤',
      condition: 'bot=bot-release; 撰写版本发布说明时',
    });

    // Verify non-conversation review proposals pass human approval cleanly.
    const applied = await resolveCognitionScanProposal(UID, proposals[0].id, 'approve');
    expect(applied.status).toBe('applied');

    // Re-running review with the identical proposal title must preserve the applied decision.
    await runBotEnvelopeReview(UID, 'cogseed-task-review-1', {
      manual: true,
      runModel: async () => JSON.stringify({
        outcome: 'worse_than_expected',
        attribution: 'rule_gap',
        attributionScope: 'bot',
        reason: '再次复盘产出相同标题提案。',
        confidence: 0.9,
        proposal: {
          kind: 'ontology_rule',
          title: '发布说明必须包含灰度回滚步骤',
          condition: '撰写版本发布说明时',
          body: '重复内容不应覆盖已批准提案。',
          summary: '重复提案应被幂等忽略',
        },
      }),
    });
    const afterIdempotent = await listCognitionScanProposals(UID);
    expect(afterIdempotent.find((p) => p.id === proposals[0].id)?.status).toBe('applied');

    const doc = readOntologyMd(UID, 'personal');
    expect(doc?.parsed.rules.some((r) => r.title === '发布说明必须包含灰度回滚步骤')).toBe(true);

    // Written bot-scoped rule is visible to bot-release and isolated from bot-other.
    const releaseStanding = selectStandingOntologyMd(UID, { agentId: 'bot-release' });
    const otherStanding = selectStandingOntologyMd(UID, { agentId: 'bot-other' });
    expect(releaseStanding.catalog.some((c) => c.title === '发布说明必须包含灰度回滚步骤')).toBe(true);
    expect(otherStanding.catalog.some((c) => c.title === '发布说明必须包含灰度回滚步骤')).toBe(false);

    const releasePointers = selectOntologyMdRulePointers(UID, '撰写版本发布说明', { agentId: 'bot-release' });
    const otherPointers = selectOntologyMdRulePointers(UID, '撰写版本发布说明', { agentId: 'bot-other' });
    expect(releasePointers.pointers.some((p) => p.title === '发布说明必须包含灰度回滚步骤')).toBe(true);
    expect(otherPointers.pointers.some((p) => p.title === '发布说明必须包含灰度回滚步骤')).toBe(false);

    const finalEnv = await readBotKstarEnvelope(UID, 'cogseed-task-review-1');
    expect(finalEnv?.proposalIds).toContain(proposals[0].id);

    // Parent task lookup resolves child envelope (RunCenter parent row support).
    const { findBotKstarEnvelopeByTaskOrRun } = await import('../../../../src/main/features/kstar/envelope-store');
    const byParent = await findBotKstarEnvelopeByTaskOrRun(UID, { cogseedTaskId: 'cogseed-task-parent-1' });
    expect(byParent?.id).toBe('cogseed-task-review-1');

    // Re-reviewing with a new proposal supersedes older pending_review proposals of the same envelope.
    const { writeCognitionScanProposal } = await import('../../../../src/main/features/cognition/scan/store');
    await writeCognitionScanProposal(UID, { ...proposals[0], status: 'pending_review', resolvedAt: undefined, resolution: undefined });
    await runBotEnvelopeReview(UID, 'cogseed-task-review-1', {
      manual: true,
      runModel: async () => JSON.stringify({
        outcome: 'worse_than_expected',
        attribution: 'rule_gap',
        attributionScope: 'bot',
        reason: '升级版硬证据复盘结论。',
        confidence: 0.95,
        proposal: {
          kind: 'ontology_rule',
          title: '发布说明必须附带灰度与全量回滚预案',
          condition: '撰写版本发布说明时',
          body: '每次生成版本发布说明时，必须在末尾单列灰度与全量回滚触发条件与步骤。',
          summary: '升级版回滚检查规则',
        },
      }),
    });
    const afterReReview = await listCognitionScanProposals(UID);
    const pendingAfter = afterReReview.filter((p) => p.status === 'pending_review');
    expect(pendingAfter).toHaveLength(1);
    expect(pendingAfter[0].target?.title).toBe('发布说明必须附带灰度与全量回滚预案');
    expect(afterReReview.find((p) => p.id === proposals[0].id)?.status).toBe('superseded');
    const envAfterSupersede = await readBotKstarEnvelope(UID, 'cogseed-task-review-1');
    expect(envAfterSupersede?.proposalIds).toEqual([pendingAfter[0].id]);
  });

  it('bootstraps personal ONTOLOGY.md on fresh accounts and routes non-self-built skill patches to linked ontology rules', async () => {
    (await import('../../../../src/main/features/users')).initActiveUser({ defaultLocalId: UID });
    const { listCognitionScanProposals } = await import('../../../../src/main/features/cognition/scan/store');
    const { resolveCognitionScanProposal } = await import('../../../../src/main/features/cognition/scan/proposals');
    const { createBotKstarHarness } = await import('../../../../src/main/features/kstar/bot-kstar-harness');
    const { runBotEnvelopeReview } = await import('../../../../src/main/features/kstar/bot-kstar-review');

    const harness = createBotKstarHarness({
      userId: UID,
      envelopeId: 'cogseed-task-fresh-1',
      botId: 'bot-ops',
      engineTrack: 'cogseed-native',
      triggerKind: 'routine',
      learningPolicy: 'allowed',
      goalText: '巡检集群日志',
    });
    await harness.beforeTurn();
    harness.afterTool({ id: 's1', name: 'run_skill', status: 'ok', skillId: 'marketplace-log-check' });
    await harness.afterTurn({
      finalStatus: 'completed',
      finalText: '完成巡检',
      skipAsyncReview: true,
    });

    const review = await runBotEnvelopeReview(UID, 'cogseed-task-fresh-1', {
      manual: true,
      runModel: async () => JSON.stringify({
        outcome: 'better_than_expected',
        attribution: 'skill_gap',
        attributionScope: 'skill',
        targetSkillId: 'marketplace-log-check',
        reason: '巡检前先按错误级别过滤能大幅提速。',
        confidence: 0.85,
        proposal: {
          kind: 'skill_patch',
          skillId: 'marketplace-log-check',
          title: '日志巡检先过滤 ERROR 级别',
          body: '调用日志检查技能前先限定 ERROR/FATAL 级别窗口，避免拉取全量 INFO 日志。',
          summary: '补充日志巡检过滤建议',
        },
      }),
    });
    expect(review?.status).toBe('completed');

    const proposals = await listCognitionScanProposals(UID);
    expect(proposals).toHaveLength(1);
    // Non-self-built skill safely degrades into an approvable ontology rule referencing [[skill:marketplace-log-check]].
    expect(proposals[0].ontologyMdPatch?.mutation).toMatchObject({
      kind: 'upsertRule',
      title: '日志巡检先过滤 ERROR 级别',
    });
    expect(
      proposals[0].ontologyMdPatch?.mutation.kind === 'upsertRule'
        ? proposals[0].ontologyMdPatch.mutation.body
        : '',
    ).toContain('[[skill:marketplace-log-check]]');

    const applied = await resolveCognitionScanProposal(UID, proposals[0].id, 'approve');
    expect(applied.status).toBe('applied');
  });

  it('builds anchored find/replace skill patches when evals exist, degrades cleanly when missing, deduplicates concurrent reviews, and guards account switches', async () => {
    const { initActiveUser } = await import('../../../../src/main/features/users');
    initActiveUser({ defaultLocalId: UID });
    const { userSkillsDir } = await import('../../../../src/main/paths');
    const { listCognitionScanProposals } = await import('../../../../src/main/features/cognition/scan/store');
    const { resolveCognitionScanProposal } = await import('../../../../src/main/features/cognition/scan/proposals');
    const { createBotKstarHarness } = await import('../../../../src/main/features/kstar/bot-kstar-harness');
    const { runBotEnvelopeReview } = await import('../../../../src/main/features/kstar/bot-kstar-review');
    const { findBotKstarEnvelopeByTaskOrRun, readBotKstarEnvelope } = await import('../../../../src/main/features/kstar/envelope-store');

    // 1) Self-built skill with evals/evals.json receives anchored find/replace patch & approves cleanly.
    const goodSkillDir = path.join(userSkillsDir(UID), 'bot-release-check');
    fs.mkdirSync(path.join(goodSkillDir, 'evals'), { recursive: true });
    fs.writeFileSync(
      path.join(goodSkillDir, 'SKILL.md'),
      [
        '---',
        'name: Release Check',
        'description: Verify release checklist before publishing.',
        '---',
        '',
        '# Release Check',
        '',
        'Always verify git status and changelog entries before tagging.',
        '',
      ].join('\n'),
      'utf8',
    );
    fs.writeFileSync(
      path.join(goodSkillDir, 'evals', 'evals.json'),
      JSON.stringify({ cases: [{ id: 'case-1', prompt: 'check release', expected: 'checklist verified' }] }),
      'utf8',
    );

    // 2) Self-built skill without evals/evals.json degrades safely to an ontology rule referencing [[skill:...]].
    const noEvalSkillDir = path.join(userSkillsDir(UID), 'bot-no-eval-skill');
    fs.mkdirSync(noEvalSkillDir, { recursive: true });
    fs.writeFileSync(
      path.join(noEvalSkillDir, 'SKILL.md'),
      '---\nname: No Eval\ndescription: Skill without eval suite.\n---\n\nRun checks carefully.\n',
      'utf8',
    );

    const h1 = createBotKstarHarness({
      userId: UID,
      envelopeId: 'cogseed-task-skill-patch-1',
      cogseedTaskId: 'cogseed-task-skill-patch-1',
      parentEnvelopeId: 'cogseed-parent-priority',
      botId: 'bot-release',
      engineTrack: 'group-chat',
      triggerKind: 'interactive',
      learningPolicy: 'allowed',
      goalText: '执行发版前检查',
    });
    // Concurrent beforeTurn + onForecast race must still freeze model_forecast.
    const hRace = createBotKstarHarness({
      userId: UID,
      envelopeId: 'cogseed-task-race-1',
      cogseedTaskId: 'cogseed-task-race-1',
      parentEnvelopeId: 'cogseed-parent-priority',
      botId: 'bot-helper',
      engineTrack: 'cogseed-native',
      triggerKind: 'delegated',
      learningPolicy: 'allowed',
      goalText: '委派子任务检查依赖',
    });
    await Promise.all([
      hRace.beforeTurn(),
      hRace.onForecast({ summary: '模型显式预测结果', acceptanceSignals: ['依赖清单通过'] }),
    ]);
    const racedStored = await readBotKstarEnvelope(UID, 'cogseed-task-race-1');
    expect(racedStored?.forecast?.source).toBe('model_forecast');
    expect(racedStored?.forecast?.acceptanceSignals).toEqual(['依赖清单通过']);

    await h1.onForecast({ summary: '完成发版检查并确认回滚脚本', acceptanceSignals: ['通过检查'] });
    h1.afterTool({ id: 'sk1', name: 'run_skill', status: 'ok', skillId: 'bot-release-check' });
    await h1.afterTurn({ finalStatus: 'completed', finalText: '检查完成', skipAsyncReview: true });

    // Parent task lookup prefers non-delegated root envelope over newer delegated child.
    const preferredParent = await findBotKstarEnvelopeByTaskOrRun(UID, { cogseedTaskId: 'cogseed-parent-priority' });
    expect(preferredParent?.id).toBe('cogseed-task-skill-patch-1');

    // Concurrent runBotEnvelopeReview calls deduplicate to a single model invocation.
    let modelCalls = 0;
    const reviewPayload = JSON.stringify({
      outcome: 'worse_than_expected',
      attribution: 'skill_gap',
      attributionScope: 'skill',
      targetSkillId: 'bot-release-check',
      reason: '缺少锁文件一致性校验步骤。',
      confidence: 0.9,
      proposal: {
        kind: 'skill_patch',
        skillId: 'bot-release-check',
        title: '补充锁文件一致性校验',
        body: '发布前同时检查 package-lock.json 与依赖版本是否同步。',
        summary: '在自建技能中补充锁文件校验步骤',
      },
    });
    const [rA, rB] = await Promise.all([
      runBotEnvelopeReview(UID, 'cogseed-task-skill-patch-1', {
        manual: true,
        runModel: async () => {
          modelCalls += 1;
          await new Promise((resolve) => setTimeout(resolve, 25));
          return reviewPayload;
        },
      }),
      runBotEnvelopeReview(UID, 'cogseed-task-skill-patch-1', {
        manual: true,
        runModel: async () => {
          modelCalls += 1;
          return reviewPayload;
        },
      }),
    ]);
    expect(modelCalls).toBe(1);
    expect(rA?.status).toBe('completed');
    expect(rB?.status).toBe('completed');

    const skillProposals = (await listCognitionScanProposals(UID)).filter((p) => p.sourceEnvelopeId === 'cogseed-task-skill-patch-1');
    expect(skillProposals).toHaveLength(1);
    expect(skillProposals[0].skillPatch?.find).toBeTruthy();
    expect(skillProposals[0].skillPatch?.replace).toContain('## 经验补充：补充锁文件一致性校验');
    expect(skillProposals[0].skillPatch?.content).toBeUndefined();

    const skillApplied = await resolveCognitionScanProposal(UID, skillProposals[0].id, 'approve', {
      scan: async () => ({ blocked: false }),
    });
    expect(skillApplied.status).toBe('applied');
    const updatedSkillMd = fs.readFileSync(path.join(goodSkillDir, 'SKILL.md'), 'utf8');
    expect(updatedSkillMd).toContain('name: Release Check');
    expect(updatedSkillMd).toContain('## 经验补充：补充锁文件一致性校验');

    // Missing evals/evals.json degrades to ontology rule proposal rather than failing approval.
    const hNoEval = createBotKstarHarness({
      userId: UID,
      envelopeId: 'cogseed-task-no-eval',
      botId: 'bot-release',
      engineTrack: 'cogseed-native',
      triggerKind: 'routine',
      learningPolicy: 'allowed',
      goalText: '跑无 eval 套件的自建技能',
    });
    await hNoEval.beforeTurn();
    hNoEval.afterTool({ id: 'sk2', name: 'run_skill', status: 'ok', skillId: 'bot-no-eval-skill' });
    await hNoEval.afterTurn({ finalStatus: 'completed', finalText: '完成', skipAsyncReview: true });
    await runBotEnvelopeReview(UID, 'cogseed-task-no-eval', {
      manual: true,
      runModel: async () => JSON.stringify({
        outcome: 'worse_than_expected',
        attribution: 'skill_gap',
        attributionScope: 'skill',
        targetSkillId: 'bot-no-eval-skill',
        reason: '缺验证用例应降级落本体规则。',
        confidence: 0.88,
        proposal: {
          kind: 'skill_patch',
          skillId: 'bot-no-eval-skill',
          title: '补充参数校验说明',
          body: '调用前先确认必填参数不为空。',
          summary: '降级为关联技能的本体规则',
        },
      }),
    });
    const degraded = (await listCognitionScanProposals(UID)).find((p) => p.sourceEnvelopeId === 'cogseed-task-no-eval');
    expect(degraded?.ontologyMdPatch?.mutation.kind).toBe('upsertRule');
    expect(degraded?.skillPatch).toBeUndefined();

    // Account switch during async review aborts disk writes cleanly.
    const hSwitch = createBotKstarHarness({
      userId: UID,
      envelopeId: 'cogseed-task-account-switch',
      botId: 'bot-release',
      engineTrack: 'cogseed-native',
      triggerKind: 'routine',
      learningPolicy: 'allowed',
      goalText: '账号切换护栏测试',
    });
    await hSwitch.beforeTurn();
    await hSwitch.afterTurn({ finalStatus: 'completed', finalText: 'done', skipAsyncReview: true });
    const switchedResult = await runBotEnvelopeReview(UID, 'cogseed-task-account-switch', {
      manual: true,
      runModel: async () => {
        initActiveUser({ defaultLocalId: 'other-switched-user' });
        return JSON.stringify({
          outcome: 'worse_than_expected',
          attribution: 'rule_gap',
          attributionScope: 'bot',
          reason: '不应写入旧账号。',
          confidence: 0.9,
          proposal: {
            kind: 'ontology_rule',
            title: '切账号后不应落盘',
            body: '切账号后必须放弃写入。',
            summary: '切账号护栏测试',
          },
        });
      },
    });
    expect(switchedResult).toBeNull();
    const leaked = (await listCognitionScanProposals(UID)).find((p) => p.sourceEnvelopeId === 'cogseed-task-account-switch');
    expect(leaked).toBeUndefined();
  });

  it('preserves record-store round-trip independently without retired legacy task-closure', async () => {
    const { readKstarJsonRecord, writeKstarJsonRecord } = await import('../../../../src/main/features/kstar/record-store');

    const now = new Date().toISOString();
    // Generic record-store works independently of retired episode-store / task-closure.
    await writeKstarJsonRecord(UID, 'evolution-nightly', {
      schemaVersion: 1,
      ownerId: UID,
      id: 'smoke-rec-1',
      createdAt: now,
      updatedAt: now,
    });
    const loaded = await readKstarJsonRecord(UID, 'evolution-nightly', 'smoke-rec-1');
    expect(loaded?.id).toBe('smoke-rec-1');
  });
});
