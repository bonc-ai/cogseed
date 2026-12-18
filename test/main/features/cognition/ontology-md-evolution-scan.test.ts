import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const uid = 'u-ontmd-scan';
let workspace: string;
let previous: string | undefined;

beforeEach(() => {
  vi.resetModules();
  previous = process.env.COGSEED_WORKSPACE_ROOT;
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'cogseed-md-scan-'));
  process.env.COGSEED_WORKSPACE_ROOT = workspace;
});

afterEach(async () => {
  await (await import('../../../helpers/drain-main-runtime')).drainMainRuntimeForTest(uid);
  if (previous === undefined) delete process.env.COGSEED_WORKSPACE_ROOT;
  else process.env.COGSEED_WORKSPACE_ROOT = previous;
  fs.rmSync(workspace, { recursive: true, force: true });
});

describe('Markdown ontology scan proposals', () => {
  it('drafts and describes native ontologyMdPatch proposals in nightly scan create & modify', async () => {
    (await import('../../../../src/main/features/users')).initActiveUser({ defaultLocalId: uid });
    const { createOntologyMd, mutateOntologyMd, readOntologyMd } = await import('../../../../src/main/features/cognition/ontology-md/store');
    const { writeCognitionScanProposal } = await import('../../../../src/main/features/cognition/scan/store');
    const { resolveCognitionScanProposal } = await import('../../../../src/main/features/cognition/scan/proposals');
    const { cognitionScanMessageHash } = await import('../../../../src/main/features/cognition/scan/snapshot');
    const sourceMessage = { id: 'msg-1', ts: '2026-12-10T02:00:00.000Z', from: 'user', to: ['commander'],
      text: '以后 PR 说明必须写出未验证部分。' };
    const { describeScanProposal } = await import('../../../../src/main/features/cognition/scan/inbox-view');
    const { extractKnowledgeFromConversation, judgeCognitionAsset } = await import('../../../../src/main/features/cognition/scan/semantic');
    await createOntologyMd(uid, { id: 'personal', title: '个人本体', scope: 'personal', access: 'owner_only' });
    await mutateOntologyMd(uid, 'personal', {
      kind: 'upsertRule',
      title: '接口超时限制',
      condition: '发起外部网络请求时',
      body: '所有外部请求加超时。',
    });

    // 1. Conversation extraction drafts native ontologyMdPatch create proposal.
    const createOutcome = await extractKnowledgeFromConversation(
      {
        userId: uid,
        order: {
          id: 'cwo-create-1',
          asset: null,
          conclusion: 'no_change',
          reason: 'conversation_pending_semantic_extraction',
          evidence: { conversationIds: ['conv-99'], reviewIds: [], usageReceiptIds: [], structuralIssueKeys: [] },
          at: '2026-12-10T02:00:00.000Z',
        },
        conversation: { id: 'conv-99', title: '代码评审规范', messages: [sourceMessage.text],
          sourceMessages: [{ conversationId: 'conv-99', messageId: sourceMessage.id, contentHash: cognitionScanMessageHash(sourceMessage) }] },
        existing: new Map(),
        at: '2026-12-10T02:00:00.000Z',
      },
      async () => JSON.stringify({
        decision: 'create',
        reason: '对话明确约定 PR 说明须列明未验证部分。',
        evidence: ['conversation:conv-99'],
        ontologyId: 'personal',
        mutation: {
          kind: 'upsertRule',
          title: 'PR 说明列明未验证项',
          condition: '提交 PR 说明时',
          body: '提交 PR 说明时必须列出本次未验证的范围与风险。',
        },
      }),
    );
    expect(createOutcome.proposal?.ontologyMdPatch?.ontologyId).toBe('personal');
    expect(createOutcome.proposal?.ontologyMdPatch?.mutation.kind).toBe('upsertRule');
    const proposal = createOutcome.proposal!;
    await writeCognitionScanProposal(uid, proposal);
    await expect(resolveCognitionScanProposal(uid, proposal.id, 'approve', { actor: 'system' }))
      .rejects.toMatchObject({ code: 'approval_required' });
    await expect(resolveCognitionScanProposal(uid, proposal.id, 'approve'))
      .rejects.toMatchObject({ code: 'source_changed' });
    expect(readOntologyMd(uid, 'personal')?.parsed.meta.version).toBe(2);

    // 2. Semantic asset judgment on an md-rule emits native ontologyMdPatch modify proposal with before/after diff.
    const modifyOutcome = await judgeCognitionAsset(
      {
        userId: uid,
        order: {
          id: 'cwo-mod-1',
          asset: { kind: 'ontology', id: 'md-rule:personal:接口超时限制', title: '接口超时限制', moduleId: 'personal', version: 2 },
          conclusion: 'no_change',
          reason: 'pending',
          evidence: { conversationIds: ['conv-100'], reviewIds: [], usageReceiptIds: [], structuralIssueKeys: [] },
          at: '2026-12-10T02:00:00.000Z',
        },
        entry: {
          ref: { kind: 'ontology', id: 'md-rule:personal:接口超时限制', title: '接口超时限制', moduleId: 'personal', version: 2 },
          matchText: '接口超时限制 所有外部请求加超时。',
          usageReceiptIds: [],
          reviewIds: [],
          structuralIssueKeys: [],
          ontologyKind: 'rule',
        },
        conversations: [{ id: 'conv-100', title: '超时标准', messages: ['外部接口超时默认 10 秒，禁止无限等待。'] }],
        reviewEvidence: {},
        mergeTargets: [],
        existing: new Map(),
        at: '2026-12-10T02:00:00.000Z',
      },
      async () => JSON.stringify({
        decision: 'modify',
        reason: '根据最新约定补充默认 10 秒超时上限。',
        evidence: ['conversation:conv-100'],
        patch: { requirement: '所有外部请求必须设置超时（默认 10 秒），禁止无限等待。' },
      }),
    );

    expect(modifyOutcome.proposal?.ontologyMdPatch?.mutation.kind).toBe('upsertRule');
    const modView = describeScanProposal(uid, modifyOutcome.proposal!);
    expect(modView.changes).toEqual([{
      key: 'requirement',
      before: '所有外部请求加超时。',
      after: '所有外部请求必须设置超时（默认 10 秒），禁止无限等待。',
    }]);

    const { conversationLayout } = await import('../../../../src/main/util/project-layout');
    const { appendJsonlAtomic, writeJson } = await import('../../../../src/main/storage');
    const layout = conversationLayout(uid, 'conv-99', null);
    const savedConversation = { ownerId: uid, conversation_id: 'conv-99', title: '代码评审规范',
      kind: 'normal', agent_id: '', skill_id: '', session_id: 'gconv-conv-99', created_at: proposal.createdAt, updated_at: proposal.createdAt };
    await writeJson(layout.metaFile, savedConversation);
    await writeJson(layout.indexFile, [savedConversation]);
    await appendJsonlAtomic(layout.messageFile, { ...sourceMessage, text: '修改后的内容' });
    await expect(resolveCognitionScanProposal(uid, proposal.id, 'approve'))
      .rejects.toMatchObject({ code: 'source_changed' });
    fs.writeFileSync(layout.messageFile, JSON.stringify(sourceMessage) + '\n');
    await expect(resolveCognitionScanProposal(uid, proposal.id, 'approve'))
      .resolves.toMatchObject({ status: 'applied', resolution: { ontologyRevision: 3 } });
    expect(readOntologyMd(uid, 'personal')?.parsed.rules.map(rule => rule.title))
      .toEqual(['接口超时限制', 'PR 说明列明未验证项']);
    await writeCognitionScanProposal(uid, {
      ...proposal,
      id: 'cprop-md-stale',
      ontologyMdPatch: {
        ontologyId: 'personal',
        expectedVersion: 2,
        mutation: { kind: 'deleteRule', ruleTitle: '接口超时限制' },
      },
    });
    await expect(resolveCognitionScanProposal(uid, 'cprop-md-stale', 'approve'))
      .rejects.toMatchObject({ code: 'baseline_changed' });
  });

  it('aligns duplicate-rule anchorId between snapshot and native ontologyMdPatch deleteRule', async () => {
    const { createOntologyMd, mutateOntologyMd } = await import('../../../../src/main/features/cognition/ontology-md/store');
    const { readCognitionAssetSnapshot } = await import('../../../../src/main/features/cognition/scan/snapshot');
    const { buildCognitionWorkOrders } = await import('../../../../src/main/features/cognition/scan/work-orders');
    await createOntologyMd(uid, { id: 'personal', title: '个人本体', scope: 'personal', access: 'task' });
    await mutateOntologyMd(uid, 'personal', {
      kind: 'upsertRule',
      title: '规则甲',
      body: '提交前必须校验格式。',
    });
    const after = await mutateOntologyMd(uid, 'personal', {
      kind: 'upsertRule',
      title: '规则乙',
      body: '提交前必须校验格式。',
    });
    const dupRule = after.parsed.rules.find((r) => r.title === '规则乙')!;
    expect(dupRule.anchorId).toBeTruthy();

    const snap = await readCognitionAssetSnapshot(uid);
    const dupEntry = snap.entries.find((e) => e.ref.title === '规则乙')!;
    expect(dupEntry.ref.id).toBe(`md-rule:personal:${dupRule.anchorId}`);
    expect(dupEntry.anchorId).toBe(dupRule.anchorId);

    const plan = buildCognitionWorkOrders({
      userId: uid,
      runId: 'csr-anchor-dup',
      at: '2026-12-10T03:00:00.000Z',
      assets: snap.entries,
      conversations: [],
      previousProposals: [],
    });
    expect(plan.proposals).toHaveLength(1);
    expect(plan.proposals[0].ontologyMdPatch).toEqual({
      ontologyId: 'personal',
      expectedVersion: 3,
      mutation: { kind: 'deleteRule', ruleTitle: dupRule.anchorId },
    });
  });
});
