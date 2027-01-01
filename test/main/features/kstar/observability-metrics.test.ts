import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const UID = 'user-observability-metrics';
let root: string;
let previousRoot: string | undefined;

function listFilesRecursive(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listFilesRecursive(full));
    else out.push(`${full}:${fs.statSync(full).size}:${fs.statSync(full).mtimeMs}`);
  }
  return out.sort();
}

beforeEach(async () => {
  vi.resetModules();
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'cogseed-kstar-obs-'));
  previousRoot = process.env.COGSEED_WORKSPACE_ROOT;
  process.env.COGSEED_WORKSPACE_ROOT = root;
  const users = await import('../../../../src/main/features/users');
  users.activateUser(UID);
});

afterEach(() => {
  if (previousRoot === undefined) delete process.env.COGSEED_WORKSPACE_ROOT;
  else process.env.COGSEED_WORKSPACE_ROOT = previousRoot;
  fs.rmSync(root, { recursive: true, force: true });
});

describe('P2c KSTAR & Harness read-only observability metrics', () => {
  it('returns null + sampleCount=0 for unlogged/empty metrics without fabricating numbers or writing disk files', async () => {
    const beforeFiles = listFilesRecursive(root);
    const { collectKstarObservabilitySummary } = await import('../../../../src/main/features/kstar/observability-metrics');
    const summary = await collectKstarObservabilitySummary(UID);
    const afterFiles = listFilesRecursive(root);

    expect(afterFiles).toEqual(beforeFiles);
    expect(typeof summary.asOf).toBe('string');

    expect(summary.retrieval).toEqual({
      standingExposureCount: 0,
      readReceiptCount: 0,
      readRecordCount: 0,
      usageReceiptCount: 0,
      emptyResultCount: 0,
      adoptionRate: null,
      sampleCount: 0,
    });
    expect(summary.writeStability.ontologyMd).toEqual({
      documentCount: 0,
      totalVersions: 0,
      byActor: { user: 0, system: 0, migration: 0 },
      rollbackCount: 0,
      proposalOutcomes: { applied: 0, superseded: 0, rejected: 0, pending: 0 },
      directWriteConflicts: 0,
      gateBlocks: 0,
      sampleCount: 0,
    });
    expect(summary.writeStability.skills).toEqual({
      evolutionTargets: {
        applied: 0,
        awaitingConfirmation: 0,
        rejected: 0,
        failed: 0,
        rolledBack: 0,
        skipped: 0,
      },
      proposalOutcomes: { applied: 0, superseded: 0, rejected: 0, pending: 0 },
      taskUsage: { skillCount: 0, totalTasks: 0, succeededTasks: 0 },
      sampleCount: 0,
    });
    expect(summary.evolutionApproval).toEqual({
      proposals: {
        total: 0,
        pendingReview: 0,
        applied: 0,
        rejected: 0,
        superseded: 0,
        approvalRate: null,
        labeledApprovalCount: 0,
      },
      reviews: {
        total: 0,
        confirmed: 0,
        pending: 0,
        rejected: 0,
        skipped: 0,
        labeledApprovalCount: 0,
        byOutcome: {},
        byAttribution: {},
      },
    });
    expect(summary.regressionSafety).toEqual({
      observedTotal: 0,
      watching: 0,
      healthy: 0,
      rolledBack: 0,
      rollbackBlocked: 0,
      rollbackRate: null,
      skillRolledBack: 0,
    });
    expect(summary.latencyAndCost).toEqual({
      turnCount: 0,
      failedTurns: 0,
      cancelledTurns: 0,
      toolCallTotal: 0,
      toolFailureCount: 0,
      toolRetryCount: 0,
      userAcceptedCount: 0,
      userRejectedCount: 0,
      episodeCount: 0,
      requirementCount: 0,
      envelopeCount: 0,
      durationP95Ms: null,
      durationSampleCount: 0,
      tokenCost: null,
      sampleCount: 0,
    });
  });

  it('aggregates all 5 dimensions from single-rail stores, remains read-only, and exposes metrics via status tool & IPC', async () => {
    const { createOntologyMd, mutateOntologyMd, rollbackOntologyMd } = await import('../../../../src/main/features/cognition/ontology-md/store');
    const { safeMdReadRefId } = await import('../../../../src/main/features/cognition/ontology-md/ref-id');
    const { recordOntologyQueryReadReceipt, recordOntologyQueryEmptyResult } = await import('../../../../src/main/features/cognition/ontology-shared/query-receipt');
    const { finalizeOntologyUsageCitations } = await import('../../../../src/main/features/cognition/ontology-shared/usage-receipt');
    const { recordRecallUsage } = await import('../../../../src/main/features/cognition/usage-service');
    const { writeCognitionScanProposal } = await import('../../../../src/main/features/cognition/scan/store');
    const { openOrGetBotKstarEnvelope, updateBotKstarEnvelope } = await import('../../../../src/main/features/kstar/envelope-store');
    const { saveOntologyObservation } = await import('../../../../src/main/features/kstar/evolution-ontology-observation');
    const { appendRunTrace } = await import('../../../../src/main/features/kstar/run-trace-store');

    // 1. ONTOLOGY.md history: create (user v1) -> mutate (system v2) -> rollback to v1 (user v3 with summary containing "回退")
    await createOntologyMd(UID, {
      id: 'personal',
      title: '观测验证本体',
      scope: 'personal',
      access: 'task',
      actor: 'user',
      summary: '初始化本体',
    });
    const v2 = await mutateOntologyMd(UID, 'personal', {
      kind: 'upsertRule',
      title: '可观测规则',
      body: '必须保留原始回执。',
    }, {
      actor: 'system',
      summary: '系统补充规则',
    });
    const rule = v2.parsed.rules.find((r) => r.title === '可观测规则')!;
    const recordId = safeMdReadRefId('rule', 'personal', rule.title, rule.anchorId);
    await rollbackOntologyMd(UID, 'personal', 1);

    // 2. Single-rail BOT KSTAR envelope with confirmed review
    const taskId = 'task-obs-1';
    const now = '2026-12-14T01:00:00.000Z';
    await openOrGetBotKstarEnvelope(UID, {
      id: taskId,
      cogseedTaskId: taskId,
      rootRunId: taskId,
      conversationId: 'gconv-obs-1',
      botId: 'bot-obs',
      engineTrack: 'cogseed-native',
      triggerKind: 'interactive',
      learningPolicy: 'allowed',
      openSource: 'before_turn_auto',
      title: '观测任务',
      goalText: '验证观测汇总',
    });
    await updateBotKstarEnvelope(UID, taskId, (cur) => ({
      ...cur,
      phase: 'closed',
      closedAt: now,
      evidence: { ...cur.evidence, finalStatus: 'completed', durationMs: 420 },
      userConfirmation: { status: 'met', decidedAt: now },
      review: {
        status: 'completed',
        outcome: 'better_than_expected',
        attribution: 'execution_gap',
        reason: '观测验证通过',
        confidence: 0.9,
        updatedAt: now,
      },
    }));

    // 3. Retrieval receipts (2 read records in 1 receipt, 1 adopted citation, 1 empty result)
    await recordOntologyQueryReadReceipt(UID, taskId, [
      { moduleId: 'personal', recordId, recordVersion: 2, kind: 'rule', sourceKind: 'user' },
      { moduleId: 'personal', recordId: 'md-rule:personal:second', recordVersion: 1, kind: 'rule', sourceKind: 'user' },
    ]);
    await finalizeOntologyUsageCitations(UID, {
      taskRunId: taskId,
      messageId: 'msg-final-1',
      finalText: `按规则执行 [[ontology:personal/${recordId}@2]]。`,
    });
    await recordOntologyQueryEmptyResult(UID, taskId, { query: '无匹配关键词' });

    // 4. Skill task usage via recall usage records
    await recordRecallUsage(UID, {
      assetId: 'skill-weekly-report',
      assetVersion: '1',
      taskRunId: taskId,
      outcome: 'succeeded',
    });

    // 5. Scan proposals (2 ontology: 1 applied + 1 rejected; 1 skill: pending_review)
    const baseEvidence = {
      conversationIds: ['gconv-obs-1'],
      reviewIds: [],
      usageReceiptIds: [],
      structuralIssueKeys: [],
    };
    await writeCognitionScanProposal(UID, {
      id: 'csp-ont-applied',
      workOrderId: 'cwo-obs-1',
      action: 'modify',
      target: { kind: 'ontology', id: recordId, title: '可观测规则', moduleId: 'personal', version: 2 },
      summary: '已采纳本体修正',
      evidence: baseEvidence,
      status: 'applied',
      createdAt: now,
      resolvedAt: now,
    });
    await writeCognitionScanProposal(UID, {
      id: 'csp-ont-rejected',
      workOrderId: 'cwo-obs-2',
      action: 'archive_delete',
      target: { kind: 'ontology', id: recordId, title: '可观测规则', moduleId: 'personal', version: 2 },
      summary: '已驳回本体删除',
      evidence: baseEvidence,
      status: 'rejected',
      createdAt: now,
      resolvedAt: now,
    });
    await writeCognitionScanProposal(UID, {
      id: 'csp-skill-pending',
      workOrderId: 'cwo-obs-3',
      action: 'modify',
      target: { kind: 'skill', id: 'skill:weekly-report', title: 'weekly-report' },
      skillPatch: { file: 'SKILL.md', find: 'old', replace: 'new' },
      summary: '待审批技能修订',
      evidence: baseEvidence,
      status: 'pending_review',
      createdAt: now,
    });

    // 6. BOT-native OntologyObservation records (1 rolled_back + 1 healthy)
    await saveOntologyObservation(UID, {
      schemaVersion: 1,
      ownerId: UID,
      id: 'obs-ont-rolled-back',
      ontologyId: 'personal',
      sourceRef: 'ksr-obs-1',
      baselineRevision: 1,
      appliedRevision: 2,
      recordIds: [recordId],
      recordVersions: { [recordId]: 2 },
      status: 'rolled_back',
      since: now,
      until: '2026-12-21T01:00:00.000Z',
      createdAt: now,
      updatedAt: now,
    });
    await saveOntologyObservation(UID, {
      schemaVersion: 1,
      ownerId: UID,
      id: 'obs-ont-healthy',
      ontologyId: 'personal',
      sourceRef: 'ksr-obs-2',
      baselineRevision: 1,
      appliedRevision: 2,
      recordIds: [recordId],
      recordVersions: { [recordId]: 2 },
      status: 'healthy',
      since: now,
      until: '2026-12-21T01:00:00.000Z',
      createdAt: now,
      updatedAt: now,
    });

    // 7. RunTraces (2 turns with standing exposure, tool calls/failures/retries, durations + 1 accepted + 1 rejected reaction)
    const todayTs = new Date().toISOString();
    await appendRunTrace(UID, {
      schemaVersion: 1,
      ownerId: UID,
      id: 'rt-turn-1',
      kind: 'turn',
      cid: 'gconv-obs-1',
      turnId: taskId,
      ts: todayTs,
      status: 'completed',
      toolTotal: 4,
      toolFailures: [{ name: 'bash', count: 1 }],
      toolRetries: [{ name: 'bash', count: 2 }],
      ontologyStandingIds: [recordId],
      durationMs: 1200,
    });
    await appendRunTrace(UID, {
      schemaVersion: 1,
      ownerId: UID,
      id: 'rt-turn-2',
      kind: 'turn',
      cid: 'gconv-obs-1',
      turnId: 'turn-obs-2',
      ts: todayTs,
      status: 'failed',
      toolTotal: 1,
      durationMs: 2500,
    });
    await appendRunTrace(UID, {
      schemaVersion: 1,
      ownerId: UID,
      id: 'rt-react-acc',
      kind: 'user_reaction',
      cid: 'gconv-obs-1',
      ts: todayTs,
      reaction: 'accepted',
    });
    await appendRunTrace(UID, {
      schemaVersion: 1,
      ownerId: UID,
      id: 'rt-react-rej',
      kind: 'user_reaction',
      cid: 'gconv-obs-1',
      ts: todayTs,
      reaction: 'rejected',
    });

    // Verify pure read-only snapshot
    const beforeFiles = listFilesRecursive(root);
    const { collectKstarObservabilitySummary } = await import('../../../../src/main/features/kstar/observability-metrics');
    const summary = await collectKstarObservabilitySummary(UID);

    expect(summary.retrieval).toEqual({
      standingExposureCount: 1,
      readReceiptCount: 1,
      readRecordCount: 2,
      usageReceiptCount: 1,
      emptyResultCount: 1,
      adoptionRate: 0.5,
      sampleCount: 3,
    });

    expect(summary.writeStability.ontologyMd).toEqual({
      documentCount: 1,
      totalVersions: 3,
      byActor: { user: 2, system: 1, migration: 0 },
      rollbackCount: 1,
      proposalOutcomes: { applied: 1, superseded: 0, rejected: 1, pending: 0 },
      directWriteConflicts: 0,
      gateBlocks: 0,
      sampleCount: 5,
    });
    expect(summary.writeStability.skills).toEqual({
      evolutionTargets: {
        applied: 0,
        awaitingConfirmation: 0,
        rejected: 0,
        failed: 0,
        rolledBack: 0,
        skipped: 0,
      },
      proposalOutcomes: { applied: 0, superseded: 0, rejected: 0, pending: 1 },
      taskUsage: { skillCount: 1, totalTasks: 1, succeededTasks: 1 },
      sampleCount: 2,
    });

    expect(summary.evolutionApproval.proposals).toEqual({
      total: 3,
      pendingReview: 1,
      applied: 1,
      rejected: 1,
      superseded: 0,
      approvalRate: 0.5,
      labeledApprovalCount: 2,
    });
    expect(summary.evolutionApproval.reviews).toMatchObject({
      total: 1,
      confirmed: 1,
      pending: 0,
      rejected: 0,
      skipped: 0,
      byOutcome: { better_than_expected: 1 },
      byAttribution: { execution_gap: 1 },
    });

    expect(summary.regressionSafety).toEqual({
      observedTotal: 2,
      watching: 0,
      healthy: 1,
      rolledBack: 1,
      rollbackBlocked: 0,
      rollbackRate: 0.5,
      skillRolledBack: 0,
    });

    expect(summary.latencyAndCost).toEqual({
      turnCount: 2,
      failedTurns: 1,
      cancelledTurns: 0,
      toolCallTotal: 5,
      toolFailureCount: 1,
      toolRetryCount: 2,
      userAcceptedCount: 2,
      userRejectedCount: 1,
      episodeCount: 0,
      requirementCount: 0,
      envelopeCount: 1,
      durationP95Ms: 2500,
      durationSampleCount: 2,
      tokenCost: null,
      sampleCount: 2,
    });

    // Expose via read_cognition_status tool (`sections: ['metrics']`) and IPC (`cognition.observability.summary`)
    const { createCognitionStatusTools } = await import('../../../../src/main/model/core-agent/cognition-status-tools');
    const [statusTool] = createCognitionStatusTools({ userId: UID });
    const toolRes = await statusTool.execute({ sections: ['metrics'] });
    const parsedTool = JSON.parse(toolRes.content) as { sections: { metrics: typeof summary } };
    expect(parsedTool.sections.metrics).toMatchObject({
      retrieval: summary.retrieval,
      writeStability: summary.writeStability,
      evolutionApproval: summary.evolutionApproval,
      regressionSafety: summary.regressionSafety,
      latencyAndCost: summary.latencyAndCost,
    });

    const { invokeHandlers } = await import('../../../../src/main/ipc/cognition');
    const ipcRes = await invokeHandlers['cognition.observability.summary']({}, { userId: UID });
    expect(ipcRes.summary).toMatchObject({
      retrieval: summary.retrieval,
      writeStability: summary.writeStability,
      evolutionApproval: summary.evolutionApproval,
      regressionSafety: summary.regressionSafety,
      latencyAndCost: summary.latencyAndCost,
    });

    const afterFiles = listFilesRecursive(root);
    expect(afterFiles).toEqual(beforeFiles);
  });

  it('aggregates multiple BotTaskKstarEnvelopes and tracks real write conflicts and gate blocks', async () => {
    const { createOntologyMd, saveOntologyMd } = await import('../../../../src/main/features/cognition/ontology-md/store');
    const { recordCognitionWriteDiagnostic } = await import('../../../../src/main/features/cognition/write-diagnostics');
    const { openOrGetBotKstarEnvelope, updateBotKstarEnvelope } = await import('../../../../src/main/features/kstar/envelope-store');
    const { collectKstarObservabilitySummary } = await import('../../../../src/main/features/kstar/observability-metrics');

    const at = new Date().toISOString();

    // 1. Trigger a real optimistic-lock version conflict in saveOntologyMd + a gate_blocked diagnostic
    await createOntologyMd(UID, {
      id: 'personal',
      title: '冲突测试本体',
      scope: 'personal',
      access: 'task',
      markdown: '---\nid: personal\ntitle: 冲突测试本体\nscope: personal\naccess: task\nstatus: active\nversion: 1\n---\n',
    });
    await expect(saveOntologyMd(UID, 'personal', '---\nid: personal\ntitle: 冲突测试本体\nscope: personal\naccess: task\nstatus: active\nversion: 2\n---\n', {
      expectedVersion: 99,
      actor: 'user',
    })).rejects.toThrow();
    recordCognitionWriteDiagnostic(UID, { kind: 'gate_blocked', source: 'candidate_gate', code: 'security_gate_blocked', at });

    // 2. Confirmed interactive envelope
    await openOrGetBotKstarEnvelope(UID, {
      id: 'task-env-1',
      cogseedTaskId: 'task-env-1',
      rootRunId: 'run-env-1',
      botId: 'bot-a',
      engineTrack: 'group-chat',
      triggerKind: 'interactive',
      learningPolicy: 'allowed',
      openSource: 'forecast_tool',
      title: '交互任务',
      goalText: '交互任务',
    });
    await updateBotKstarEnvelope(UID, 'task-env-1', (cur) => ({
      ...cur,
      phase: 'closed',
      closedAt: at,
      evidence: { ...cur.evidence, finalStatus: 'completed', durationMs: 1000, toolCalls: [{ name: 'bash', status: 'ok', at }] },
      userConfirmation: { status: 'met', decidedAt: at },
      review: { status: 'completed', outcome: 'met_expected', attribution: 'unclear', updatedAt: at },
    }));

    // 3. Pending routine envelope
    await openOrGetBotKstarEnvelope(UID, {
      id: 'task-bot-only-2',
      cogseedTaskId: 'task-bot-only-2',
      rootRunId: 'run-bot-only-2',
      botId: 'bot-ops',
      engineTrack: 'cogseed-native',
      triggerKind: 'routine',
      learningPolicy: 'allowed',
      openSource: 'before_turn_auto',
      title: 'BOT 独立巡检',
      goalText: '检查发布状态',
      knowledge: {
        ontologyDocIds: ['personal'],
        l1RuleIds: ['md-rule:personal:r1'],
        skillCatalogIds: ['ops-check'],
      },
    });
    await updateBotKstarEnvelope(UID, 'task-bot-only-2', (cur) => ({
      ...cur,
      phase: 'closed',
      closedAt: at,
      knowledge: {
        ...cur.knowledge,
        l2ReadRefs: ['md-rule:personal:r2', 'md-rule:personal:r3'],
        invokedSkills: [{ skillId: 'ops-check', status: 'ok', at }],
      },
      evidence: {
        ...cur.evidence,
        finalStatus: 'failed',
        durationMs: 2400,
        toolCalls: [
          { name: 'bash', status: 'ok', at },
          { name: 'write_file', status: 'error', at },
        ],
      },
      userConfirmation: { status: 'pending' },
      review: { status: 'completed', outcome: 'worse_than_expected', attribution: 'skill_gap', updatedAt: at },
    }));

    const beforeFiles = listFilesRecursive(root);
    const summary = await collectKstarObservabilitySummary(UID);
    expect(listFilesRecursive(root)).toEqual(beforeFiles);

    expect(summary.retrieval.standingExposureCount).toBe(1);
    expect(summary.retrieval.readReceiptCount).toBe(1);
    expect(summary.retrieval.readRecordCount).toBe(2);
    expect(summary.writeStability.ontologyMd.directWriteConflicts).toBe(1);
    expect(summary.writeStability.ontologyMd.gateBlocks).toBe(1);
    expect(summary.writeStability.skills.taskUsage.skillCount).toBe(1);
    expect(summary.writeStability.skills.taskUsage.totalTasks).toBe(1);
    expect(summary.evolutionApproval.reviews).toMatchObject({
      total: 2,
      confirmed: 1,
      pending: 1,
      byOutcome: { met_expected: 1, worse_than_expected: 1 },
      byAttribution: { unclear: 1, skill_gap: 1 },
    });
    expect(summary.latencyAndCost).toMatchObject({
      envelopeCount: 2,
      episodeCount: 0,
      turnCount: 2,
      failedTurns: 1,
      toolCallTotal: 3,
      toolFailureCount: 1,
      durationSampleCount: 2,
      durationP95Ms: 2400,
    });
  });

  it('deduplicates interactive BOT turns by turnIds against RunTrace and ontology read receipts', async () => {
    const { appendRunTrace } = await import('../../../../src/main/features/kstar/run-trace-store');
    const { recordOntologyQueryReadReceipt } = await import('../../../../src/main/features/cognition/ontology-shared/query-receipt');
    const { openOrGetBotKstarEnvelope, updateBotKstarEnvelope } = await import('../../../../src/main/features/kstar/envelope-store');
    const { collectKstarObservabilitySummary } = await import('../../../../src/main/features/kstar/observability-metrics');

    const at = new Date().toISOString();
    const turnId = 'turn-interactive-42';
    await appendRunTrace(UID, {
      schemaVersion: 1,
      ownerId: UID,
      id: `rt-${turnId}`,
      kind: 'turn',
      cid: 'gconv-int-1',
      turnId,
      ts: at,
      actorId: 'bot-a',
      status: 'completed',
      toolTotal: 2,
      toolFailures: [{ tool: 'bash', count: 1 }],
      ontologyStandingIds: ['md-rule:personal:r1'],
    });
    await recordOntologyQueryReadReceipt(UID, turnId, [
      { moduleId: 'personal', recordId: 'md-rule:personal:r2', recordVersion: 1, kind: 'rule', sourceKind: 'user' },
    ]);

    await openOrGetBotKstarEnvelope(UID, {
      id: 'run-interactive-root-42',
      rootRunId: 'run-interactive-root-42',
      turnId,
      botId: 'bot-a',
      engineTrack: 'group-chat',
      triggerKind: 'interactive',
      learningPolicy: 'allowed',
      openSource: 'forecast_tool',
      title: '交互回合去重验证',
      goalText: '交互回合去重验证',
      knowledge: {
        ontologyDocIds: ['personal'],
        l1RuleIds: ['md-rule:personal:r1'],
      },
    });
    await updateBotKstarEnvelope(UID, 'run-interactive-root-42', (cur) => ({
      ...cur,
      phase: 'closed',
      closedAt: at,
      knowledge: { ...cur.knowledge, l2ReadRefs: ['md-rule:personal:r2'] },
      evidence: {
        ...cur.evidence,
        finalStatus: 'completed',
        durationMs: 900,
        toolCalls: [
          { name: 'bash', status: 'error', at },
          { name: 'read_file', status: 'ok', at },
        ],
      },
      userConfirmation: { status: 'met', decidedAt: at },
    }));

    const summary = await collectKstarObservabilitySummary(UID);
    expect(summary.retrieval.standingExposureCount).toBe(1);
    expect(summary.retrieval.readReceiptCount).toBe(1);
    expect(summary.retrieval.readRecordCount).toBe(1);
    expect(summary.latencyAndCost.turnCount).toBe(1);
    expect(summary.latencyAndCost.toolCallTotal).toBe(2);
    expect(summary.latencyAndCost.toolFailureCount).toBe(1);
    expect(summary.latencyAndCost.userAcceptedCount).toBe(1);
  });
});
