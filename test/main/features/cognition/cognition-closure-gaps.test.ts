import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

describe('cognition closure gaps (scan nightly summary, resolved inbox, skill usage)', () => {
  let root: string;
  let prevRoot: string | undefined;
  const uid = 'closure-gap-user';

  beforeEach(async () => {
    prevRoot = process.env.COGSEED_WORKSPACE_ROOT;
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'cogseed-closure-gaps-'));
    process.env.COGSEED_WORKSPACE_ROOT = root;
    vi.resetModules();
    const { activateUser } = await import('../../../../src/main/features/users');
    activateUser(uid);
  });

  afterEach(() => {
    if (prevRoot === undefined) delete process.env.COGSEED_WORKSPACE_ROOT;
    else process.env.COGSEED_WORKSPACE_ROOT = prevRoot;
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('merges cognition scan proposals and asset counts into NightlyRunRecord and preserves them across extraction', async () => {
    const { runNightlyEvolution, readNightlyRun } = await import('../../../../src/main/features/kstar/nightly-evolution');
    const summary = await runNightlyEvolution(uid, 'manual', {
      runCognitionScan: async () => ({
        ok: true,
        receipt: {
          schemaVersion: 1,
          ownerId: uid,
          id: 'csr-test-1',
          runId: 'csr-test-1',
          trigger: 'manual',
          startedAt: '2026-12-22T01:00:00.000Z',
          finishedAt: '2026-12-22T01:00:05.000Z',
          status: 'completed',
          window: { from: null, to: '2026-12-22T01:00:00.000Z' },
          snapshot: { ontologyRecords: 8, skills: 3, conversations: 2, assets: 11 },
          counts: { workOrders: 4, noChange: 1, proposals: 2, skipped: 0, failed: 0 },
          workOrders: [],
          proposals: [
            {
              id: 'csp-ont-1',
              workOrderId: 'cwo-1',
              action: 'modify',
              target: { kind: 'ontology', id: 'md-rule:personal:r1', title: '示例规则', version: 3 },
              summary: '更新示例规则口径',
              evidence: { conversationIds: ['conv-1'], reviewIds: [], usageReceiptIds: [], structuralIssueKeys: [] },
              status: 'pending_review',
              createdAt: '2026-12-22T01:00:02.000Z',
            },
            {
              id: 'csp-skill-1',
              workOrderId: 'cwo-2',
              action: 'modify',
              target: { kind: 'skill', id: 'review-script', title: '审稿技能', version: 1 },
              skillPatch: { file: 'SKILL.md', find: '旧流程', replace: '新流程' },
              summary: '补充审稿合规检查项',
              evidence: { conversationIds: ['conv-1'], reviewIds: [], usageReceiptIds: [], structuralIssueKeys: [] },
              status: 'pending_review',
              createdAt: '2026-12-22T01:00:03.000Z',
            },
          ],
          errors: [],
        },
      }),
      runExtraction: async () => ({
        ran: true,
        reviewDay: '2026-12-21',
        counts: { conversations: 1, candidates: 0, inspected: 0, findings: 0, pendingBefore: 0, superseded: 0 },
        items: [],
      }),
      runModel: async () => ({ ok: true, text: '{}' }),
    });

    expect(summary.status).toBe('completed');
    expect(summary.counts.candidates).toBe(2);
    expect(summary.counts.inspected).toBe(11);
    expect(summary.counts.conversations).toBe(2);

    const record = await readNightlyRun(uid, summary.runId!);
    expect(record).toBeTruthy();
    const scanEntries = (record?.items || []).filter((item) => item.stage === 'inspection');
    expect(scanEntries).toHaveLength(2);
    expect(scanEntries.map((item) => item.candidateIds?.[0])).toEqual(['csp-ont-1', 'csp-skill-1']);
    expect(scanEntries.every((item) => item.outcome === 'awaiting_confirmation')).toBe(true);
    expect(record?.counts.awaiting).toBe(2);
    expect(record?.counts.pending).toBe(2);
  });

  it('readNightlyStatus preserves scan conversations, candidates, pending, and open scan candidateIds in lastRun', async () => {
    const { writeCognitionScanProposal } = await import('../../../../src/main/features/cognition/scan/store');
    const { runNightlyEvolution, readNightlyStatus } = await import('../../../../src/main/features/kstar/nightly-evolution');

    const proposalA = {
      id: 'csp-status-ont-1',
      workOrderId: 'cwo-status-1',
      action: 'modify' as const,
      target: { kind: 'ontology' as const, id: 'md-rule:personal:r1', title: '示例规则', version: 2 },
      summary: '更新示例规则口径',
      evidence: { conversationIds: ['conv-s1'], reviewIds: [], usageReceiptIds: [], structuralIssueKeys: [] },
      status: 'pending_review' as const,
      createdAt: '2026-12-22T02:00:01.000Z',
    };
    const proposalB = {
      id: 'csp-status-skill-1',
      workOrderId: 'cwo-status-2',
      action: 'modify' as const,
      target: { kind: 'skill' as const, id: 'sample-compliance', title: '示例合规审稿', version: 1 },
      skillPatch: { file: 'SKILL.md', find: '旧流程', replace: '新流程' },
      summary: '补充示例合规检查项',
      evidence: { conversationIds: ['conv-s2'], reviewIds: [], usageReceiptIds: [], structuralIssueKeys: [] },
      status: 'pending_review' as const,
      createdAt: '2026-12-22T02:00:02.000Z',
    };
    await writeCognitionScanProposal(uid, proposalA);
    await writeCognitionScanProposal(uid, proposalB);

    await runNightlyEvolution(uid, 'manual', {
      runCognitionScan: async () => ({
        ok: true,
        receipt: {
          schemaVersion: 1,
          ownerId: uid,
          id: 'csr-status-1',
          runId: 'csr-status-1',
          trigger: 'manual',
          startedAt: '2026-12-22T02:00:00.000Z',
          finishedAt: '2026-12-22T02:00:05.000Z',
          status: 'completed',
          window: { from: null, to: '2026-12-22T02:00:00.000Z' },
          snapshot: { ontologyRecords: 5, skills: 2, conversations: 3, assets: 7 },
          counts: { workOrders: 3, noChange: 1, proposals: 2, skipped: 0, failed: 0 },
          workOrders: [],
          proposals: [proposalA, proposalB],
          errors: [],
        },
      }),
      runExtraction: async () => ({
        ran: true,
        reviewDay: '2026-12-21',
        counts: { conversations: 0, candidates: 0, inspected: 0, findings: 0, pendingBefore: 0, superseded: 0 },
        items: [],
      }),
      runModel: async () => ({ ok: true, text: '{}' }),
    });

    const status = await readNightlyStatus(uid);
    expect(status.lastRun).toBeTruthy();
    expect(status.lastRun?.counts.conversations).toBe(3);
    expect(status.lastRun?.counts.candidates).toBe(2);
    expect(status.lastRun?.counts.pending).toBe(2);
    expect(status.lastRun?.items.flatMap((item) => item.candidateIds || [])).toEqual([
      'csp-status-ont-1',
      'csp-status-skill-1',
    ]);
  });

  it('preserves scanSweep when extraction is held, ignores errors on cancelled scan, and surfaces partial scan failures', async () => {
    const { runNightlyEvolution, readNightlyRun } = await import('../../../../src/main/features/kstar/nightly-evolution');

    const heldSummary = await runNightlyEvolution(uid, 'manual', {
      runCognitionScan: async () => ({
        ok: true,
        receipt: {
          schemaVersion: 1,
          ownerId: uid,
          id: 'csr-held-1',
          runId: 'csr-held-1',
          trigger: 'manual',
          startedAt: '2026-12-22T03:00:00.000Z',
          finishedAt: '2026-12-22T03:00:02.000Z',
          status: 'completed',
          window: { from: null, to: '2026-12-22T03:00:00.000Z' },
          snapshot: { ontologyRecords: 4, skills: 1, conversations: 2, assets: 5 },
          counts: { workOrders: 2, noChange: 1, proposals: 1, skipped: 0, failed: 0 },
          workOrders: [],
          proposals: [
            {
              id: 'csp-held-1',
              workOrderId: 'cwo-held-1',
              action: 'modify',
              target: { kind: 'ontology', id: 'md-rule:personal:r1', title: '示例规则', version: 1 },
              summary: '更新示例规则口径',
              evidence: { conversationIds: ['conv-h1'], reviewIds: [], usageReceiptIds: [], structuralIssueKeys: [] },
              status: 'pending_review',
              createdAt: '2026-12-22T03:00:01.000Z',
            },
          ],
          errors: [],
        },
      }),
    });
    expect(heldSummary.counts.conversations).toBe(2);
    expect(heldSummary.counts.inspected).toBe(5);
    expect(heldSummary.counts.candidates).toBe(1);
    const heldRecord = await readNightlyRun(uid, heldSummary.runId!);
    expect(heldRecord?.sweep?.ran).toBe(true);
    expect(heldRecord?.sweep?.conversations).toBe(2);
    expect(heldRecord?.sweep?.inspected).toBe(5);
    expect(heldRecord?.sweep?.candidates).toBe(1);

    const cancelledSummary = await runNightlyEvolution(uid, 'manual', {
      runCognitionScan: async () => ({
        ok: false,
        receipt: {
          schemaVersion: 1,
          ownerId: uid,
          id: 'csr-cancel-1',
          runId: 'csr-cancel-1',
          trigger: 'manual',
          startedAt: '2026-12-22T03:05:00.000Z',
          finishedAt: '2026-12-22T03:05:01.000Z',
          status: 'cancelled',
          reason: 'cancelled',
          window: { from: null, to: '2026-12-22T03:05:00.000Z' },
          snapshot: { ontologyRecords: 2, skills: 1, conversations: 1, assets: 3 },
          counts: { workOrders: 1, noChange: 1, proposals: 0, skipped: 0, failed: 0 },
          workOrders: [],
          proposals: [],
          errors: ['AbortError: user stopped scan'],
        },
      }),
    });
    expect(cancelledSummary.failed).toBe(0);
    expect(cancelledSummary.counts.failed).toBe(0);
    const cancelledRecord = await readNightlyRun(uid, cancelledSummary.runId!);
    expect((cancelledRecord?.items || []).some((item) => item.outcome === 'failed')).toBe(false);

    const partialSummary = await runNightlyEvolution(uid, 'manual', {
      runCognitionScan: async () => ({
        ok: false,
        receipt: {
          schemaVersion: 1,
          ownerId: uid,
          id: 'csr-partial-1',
          runId: 'csr-partial-1',
          trigger: 'manual',
          startedAt: '2026-12-22T03:10:00.000Z',
          finishedAt: '2026-12-22T03:10:03.000Z',
          status: 'partial',
          reason: 'semantic_model_failed',
          window: { from: null, to: '2026-12-22T03:10:00.000Z' },
          snapshot: { ontologyRecords: 3, skills: 1, conversations: 1, assets: 4 },
          counts: { workOrders: 2, noChange: 1, proposals: 0, skipped: 0, failed: 1 },
          workOrders: [
            {
              id: 'cwo-fail-1',
              asset: { kind: 'ontology', id: 'md-rule:personal:r1', title: '示例规则' },
              conclusion: 'no_change',
              reason: 'semantic_model_failed',
              evidence: { conversationIds: ['conv-p1'], reviewIds: [], usageReceiptIds: [], structuralIssueKeys: [] },
              at: '2026-12-22T03:10:02.000Z',
            },
          ],
          proposals: [],
          errors: [],
        },
      }),
      runExtraction: async () => ({
        ran: true,
        reviewDay: '2026-12-21',
        counts: { conversations: 0, candidates: 0, inspected: 0, findings: 0, pendingBefore: 0, superseded: 0 },
        items: [],
      }),
    });
    expect(partialSummary.failed).toBe(1);
    expect(partialSummary.status).toBe('failed');
    expect(partialSummary.reason).toBe('semantic_model_failed');
    const partialRecord = await readNightlyRun(uid, partialSummary.runId!);
    const failedItems = (partialRecord?.items || []).filter((item) => item.outcome === 'failed');
    expect(failedItems).toHaveLength(1);
    expect(failedItems[0]?.reasons).toContain('semantic_model_failed');
  });

  it('lists resolved scan proposals sorted by resolvedAt and projects renderer-safe resolution metadata', async () => {
    const { writeCognitionScanProposal } = await import('../../../../src/main/features/cognition/scan/store');
    const { listOpenCognitionScanProposals, listResolvedCognitionScanProposals } = await import('../../../../src/main/features/cognition/scan/proposals');
    const { projectCognitionScanProposal } = await import('../../../../src/main/features/cognition/scan/proposal-view');

    await writeCognitionScanProposal(uid, {
      id: 'csp-open-1',
      workOrderId: 'cwo-open',
      action: 'create',
      target: null,
      summary: '待审新规则',
      evidence: { conversationIds: [], reviewIds: [], usageReceiptIds: [], structuralIssueKeys: [] },
      status: 'pending_review',
      createdAt: '2026-12-22T01:00:00.000Z',
    });
    await writeCognitionScanProposal(uid, {
      id: 'csp-applied-1',
      workOrderId: 'cwo-applied',
      action: 'modify',
      target: { kind: 'ontology', id: 'md-rule:personal:r1', title: '规则 A', version: 2 },
      summary: '已批准规则 A',
      evidence: { conversationIds: [], reviewIds: [], usageReceiptIds: [], structuralIssueKeys: [] },
      status: 'applied',
      createdAt: '2026-12-22T01:01:00.000Z',
      resolvedAt: '2026-12-22T01:10:00.000Z',
      resolution: {
        decision: 'approve',
        actor: 'user',
        at: '2026-12-22T01:10:00.000Z',
        commandId: 'internal-cmd-secret',
        ontologyRevision: 4,
      },
    });
    await writeCognitionScanProposal(uid, {
      id: 'csp-rejected-1',
      workOrderId: 'cwo-rejected',
      action: 'archive_delete',
      target: { kind: 'ontology', id: 'md-rule:personal:r2', title: '规则 B', version: 1 },
      summary: '已拒绝规则 B',
      evidence: { conversationIds: [], reviewIds: [], usageReceiptIds: [], structuralIssueKeys: [] },
      status: 'rejected',
      createdAt: '2026-12-22T01:02:00.000Z',
      resolvedAt: '2026-12-22T01:20:00.000Z',
      resolution: {
        decision: 'reject',
        actor: 'user',
        at: '2026-12-22T01:20:00.000Z',
      },
    });

    const open = await listOpenCognitionScanProposals(uid);
    const resolved = await listResolvedCognitionScanProposals(uid, 50);
    expect(open.map((p) => p.id)).toEqual(['csp-open-1']);
    expect(resolved.map((p) => p.id)).toEqual(['csp-rejected-1', 'csp-applied-1']);

    const projected = projectCognitionScanProposal(resolved[1]);
    expect(projected.status).toBe('applied');
    expect(projected.resolvedAt).toBe('2026-12-22T01:10:00.000Z');
    expect(projected.resolution).toEqual({
      decision: 'approve',
      actor: 'user',
      at: '2026-12-22T01:10:00.000Z',
      ontologyRevision: 4,
    });
    expect(JSON.stringify(projected)).not.toContain('internal-cmd-secret');
  });

  it('projects recorded ontologyMdPatch fields for resolved proposals instead of empty live-doc diff', async () => {
    const { createOntologyMd, mutateOntologyMd } = await import('../../../../src/main/features/cognition/ontology-md/store');
    const { describeResolvedScanProposal } = await import('../../../../src/main/features/cognition/scan/inbox-view');
    const { projectCognitionScanProposal } = await import('../../../../src/main/features/cognition/scan/proposal-view');

    await createOntologyMd(uid, {
      id: 'personal',
      title: '示例本体',
      scope: 'personal',
      access: 'task',
    });
    const updatedDoc = await mutateOntologyMd(uid, 'personal', {
      kind: 'upsertRule',
      title: '示例规则',
      condition: '处理示例任务时',
      body: '更新后的示例规则正文。',
      exception: '测试场景除外',
    });
    const rule = updatedDoc.parsed.rules.find((entry) => entry.title === '示例规则')!;

    const appliedProposal = {
      id: 'csp-resolved-md-1',
      workOrderId: 'cwo-resolved-md-1',
      action: 'modify' as const,
      target: {
        kind: 'ontology' as const,
        id: `md-rule:personal:${rule.anchorId}`,
        title: '示例规则',
        moduleId: 'personal',
        version: 1,
      },
      targetVersion: 1,
      ontologyMdPatch: {
        ontologyId: 'personal',
        expectedVersion: 1,
        mutation: {
          kind: 'upsertRule' as const,
          title: '示例规则',
          condition: '处理示例任务时',
          body: '更新后的示例规则正文。',
          exception: '测试场景除外',
        },
      },
      summary: '更新示例规则口径',
      evidence: { conversationIds: ['conv-1'], reviewIds: [], usageReceiptIds: [], structuralIssueKeys: [] },
      status: 'applied' as const,
      createdAt: '2026-12-22T01:00:00.000Z',
      resolvedAt: '2026-12-22T01:10:00.000Z',
      resolution: {
        decision: 'approve' as const,
        actor: 'user' as const,
        at: '2026-12-22T01:10:00.000Z',
        ontologyRevision: updatedDoc.parsed.meta.version,
      },
    };

    const resolvedView = describeResolvedScanProposal(uid, appliedProposal);
    expect(resolvedView.targetTitle).toBe('示例规则');
    expect(resolvedView.moduleTitle).toBe('示例本体');
    expect(resolvedView.targetRecordKind).toBe('rule');
    expect(resolvedView.createFields).toEqual([
      { key: 'name', value: '示例规则' },
      { key: 'module', value: '示例本体' },
      { key: 'condition', value: '处理示例任务时' },
      { key: 'requirement', value: '更新后的示例规则正文。' },
      { key: 'exception', value: '测试场景除外' },
    ]);

    const projected = projectCognitionScanProposal(appliedProposal, resolvedView);
    expect(projected.patch?.length).toBe(5);
    expect(projected.patch?.some((row) => row.key === 'requirement' && row.value === '更新后的示例规则正文。')).toBe(true);
  });

  it('persists skill-invoked citations in settleVisibleRecall so readSkillTaskUsage reports non-zero task counts', async () => {
    const { settleVisibleRecall } = await import('../../../../src/main/features/group_chat/turn-recall');
    const { readSkillTaskUsage } = await import('../../../../src/main/features/cognition/skill-task-usage');

    await settleVisibleRecall(uid, {
      taskRunId: 'turn-skill-1',
      messageId: 'msg-skill-1',
      citations: [
        {
          asset_id: 'skill-sample-compliance',
          record_id: 'skill-sample-compliance',
          title: '示例合规审稿',
          type: 'skill_method',
          version: '2',
          scope: 'skill_invoked',
          projection_id: 'skill-invoked-turn-1',
          match_method: 'skill_invoked',
          home: 'skill',
          home_label: '认知技能',
          home_kind: 'bundle',
          home_id: 'sample-compliance',
          home_title: '示例合规审稿',
        },
      ],
      profile: [],
    });

    const usage = await readSkillTaskUsage(uid);
    expect(usage['sample-compliance']).toMatchObject({
      tasks: 1,
      succeededTasks: 1,
      lastVersion: '2',
    });
    expect(usage['sample-compliance']?.lastUsedAt).toBeTruthy();
  });

  it('records failed skill usage with tasks=1 and succeededTasks=0 when settleVisibleRecall receives skillOutcome=failed', async () => {
    const { settleVisibleRecall } = await import('../../../../src/main/features/group_chat/turn-recall');
    const { readSkillTaskUsage } = await import('../../../../src/main/features/cognition/skill-task-usage');

    await settleVisibleRecall(uid, {
      taskRunId: 'turn-skill-failed-1',
      messageId: 'msg-skill-failed-1',
      citations: [
        {
          asset_id: 'skill-sample-compliance',
          record_id: 'skill-sample-compliance',
          title: '示例合规审稿',
          type: 'skill_method',
          version: '2',
          scope: 'skill_invoked',
          projection_id: 'skill-invoked-turn-failed-1',
          match_method: 'skill_invoked',
          home: 'skill',
          home_label: '认知技能',
          home_kind: 'bundle',
          home_id: 'sample-compliance',
          home_title: '示例合规审稿',
        },
      ],
      profile: [],
      skillOutcome: 'failed',
    });

    const usage = await readSkillTaskUsage(uid);
    expect(usage['sample-compliance']).toMatchObject({
      tasks: 1,
      succeededTasks: 0,
      lastVersion: '2',
    });
  });
});
