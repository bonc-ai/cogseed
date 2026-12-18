import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

vi.mock('../../../../src/main/logger', () => ({
  createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));

const UID = 'user-cognition-scan';
let root: string;
let previous: string | undefined;

beforeEach(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'cogseed-cognition-scan-'));
  previous = process.env.COGSEED_WORKSPACE_ROOT;
  process.env.COGSEED_WORKSPACE_ROOT = root;
  vi.resetModules();
  const users = await import('../../../../src/main/features/users');
  users.activateUser(UID);
});

afterEach(() => {
  if (previous === undefined) delete process.env.COGSEED_WORKSPACE_ROOT;
  else process.env.COGSEED_WORKSPACE_ROOT = previous;
  fs.rmSync(root, { recursive: true, force: true });
});

async function seed() {
  const { createOntologyMd, mutateOntologyMd } = await import('../../../../src/main/features/cognition/ontology-md/store');
  await createOntologyMd(UID, {
    id: 'personal',
    title: '扫描验证',
    scope: 'personal',
    access: 'task',
    markdown: '---\nid: personal\ntitle: 扫描验证\nscope: personal\naccess: task\nstatus: active\nversion: 1\n---\n\n## 概念与边界\n\n## 实体与关系\n\n## 规则\n',
  });
  await mutateOntologyMd(UID, 'personal', {
    kind: 'upsertRule',
    title: '交付验证',
    body: '交付前必须包含验证段。',
  });
  const afterRules = await mutateOntologyMd(UID, 'personal', {
    kind: 'upsertRule',
    title: '交付验证副本',
    body: '交付前必须包含验证段。',
  });
  const rule0 = afterRules.parsed.rules.find((r) => r.title === '交付验证')!;
  const rule1 = afterRules.parsed.rules.find((r) => r.title === '交付验证副本')!;

  const { userSkillsDir } = await import('../../../../src/main/paths');
  const { writeJson } = await import('../../../../src/main/storage');
  const skillDir = path.join(userSkillsDir(UID), 'skill-scan-owned');
  fs.mkdirSync(skillDir, { recursive: true });
  fs.writeFileSync(path.join(skillDir, 'SKILL.md'), '---\nname: 扫描验证技能\ndescription: synthetic\n---\n\n# body\n', 'utf8');
  await writeJson(path.join(skillDir, '_meta.json'), { cognition_owned: true, cognition_source: 'formed' });
  fs.mkdirSync(path.join(skillDir, 'evals'), { recursive: true });
  await writeJson(path.join(skillDir, 'evals', 'evals.json'), {
    cases: [{ id: 'smoke', kind: 'prompt', input: 'synthetic', expected: 'synthetic' }],
  });
  const otherDir = path.join(userSkillsDir(UID), 'tool-scan-other');
  fs.mkdirSync(otherDir, { recursive: true });
  fs.writeFileSync(path.join(otherDir, 'SKILL.md'), '---\nname: 工具技能\n---\n', 'utf8');
  await writeJson(path.join(otherDir, '_meta.json'), { cognition_owned: false });

  const { conversationLayout } = await import('../../../../src/main/util/project-layout');
  const { appendJsonlAtomic } = await import('../../../../src/main/storage');
  const layout = conversationLayout(UID, 'gconv-scan', null);
  const now = '2026-11-12T00:00:00.000Z';
  const conversation = {
    ownerId: UID, conversation_id: 'gconv-scan', title: '扫描验证对话', kind: 'normal', agent_id: '', skill_id: '',
    session_id: 'gconv-gconv-scan', created_at: now, updated_at: now,
  };
  await writeJson(layout.metaFile, conversation);
  await writeJson(layout.indexFile, [conversation]);
  await appendJsonlAtomic(layout.messageFile, {
    id: 'msg-scan-1', ts: now, from: 'user', to: ['commander'], text: '以后交付验证要按交付验证这条规则检查。',
  });

  return {
    rule0RefId: `md-rule:personal:${rule0.anchorId}`,
    rule1RefId: `md-rule:personal:${rule1.anchorId}`,
    rule0AnchorId: rule0.anchorId!,
    rule1AnchorId: rule1.anchorId!,
  };
}

async function seedEntityAndConcept() {
  const { mutateOntologyMd } = await import('../../../../src/main/features/cognition/ontology-md/store');
  await mutateOntologyMd(UID, 'personal', {
    kind: 'upsertEntity',
    name: '张三',
    entityType: '人员',
    summary: '项目成员',
  });
  const after = await mutateOntologyMd(UID, 'personal', {
    kind: 'upsertConcept',
    name: '验证门禁',
    description: '交付前的检查阶段',
    boundary: '不包含日常聊天',
  });
  const entity = after.parsed.entities.find((e) => e.name === '张三')!;
  const concept = after.parsed.concepts.find((c) => c.name === '验证门禁')!;
  return {
    entityRefId: `md-entity:personal:${entity.anchorId}`,
    conceptRefId: `md-concept:personal:${concept.anchorId}`,
  };
}

async function seedUnmatchedConversation(cid = 'gconv-new-rule', text = '以后做报表都要加一列环比。') {
  const { conversationLayout } = await import('../../../../src/main/util/project-layout');
  const { readJson, writeJson, appendJsonlAtomic } = await import('../../../../src/main/storage');
  const layout = conversationLayout(UID, cid, null);
  const now = '2026-11-12T00:00:00.000Z';
  const conversation = {
    ownerId: UID, conversation_id: cid, title: `新规则对话 ${cid}`, kind: 'normal', agent_id: '', skill_id: '',
    session_id: `gconv-${cid}`, created_at: now, updated_at: now,
  };
  const existing = await readJson<unknown[]>(layout.indexFile);
  await writeJson(layout.indexFile, [...(Array.isArray(existing) ? existing : []), conversation]);
  await writeJson(layout.metaFile, conversation);
  await appendJsonlAtomic(layout.messageFile, {
    id: `msg-${cid}`, ts: now, from: 'user', to: ['commander'], text,
  });
}

async function seedSkillReview() {
  const { kstarRecordPath } = await import('../../../../src/main/features/kstar/paths');
  const { writeJson } = await import('../../../../src/main/storage');
  const now = '2026-11-12T00:00:00.000Z';
  await writeJson(kstarRecordPath(UID, 'reviews', 'ksr-skill-scan'), {
    schemaVersion: 1, ownerId: UID, id: 'ksr-skill-scan', episodeId: 'kse-skill-scan',
    skillUsage: { 'skill-scan-owned': { skillId: 'skill-scan-owned', version: '1' } },
    lesson: '这个技能已经被新的做法替代。', reason: '技能使用效果变差。',
    outcome: 'worse_than_expected', attribution: 'skill_gap', confidence: 0.9,
    reviewState: 'confirmed', reviewStatus: 'confirmed', evidenceRefs: [],
    createdAt: now, updatedAt: now,
  });
}

const UPSTREAM_CONTENT_ID = 'a1b2c3d4e5f6';

async function seedUpstreamUpdate(fromVersion = '1.0.0', toVersion = '2.0.0') {
  const { userSkillsDir, userMarketplaceSkillDir } = await import('../../../../src/main/paths');
  const { writeJson } = await import('../../../../src/main/storage');
  const skillDir = path.join(userSkillsDir(UID), 'skill-scan-owned');
  await writeJson(path.join(skillDir, '_meta.json'), {
    cognition_owned: true, cognition_source: 'manual',
    forked_from: { content_id: UPSTREAM_CONTENT_ID, version: fromVersion },
  });
  const officialDir = userMarketplaceSkillDir(UID, UPSTREAM_CONTENT_ID);
  fs.mkdirSync(officialDir, { recursive: true });
  fs.writeFileSync(path.join(officialDir, 'SKILL.md'),
    '---\nname: 扫描验证技能\ndescription: synthetic\n---\n\n# body\n\n- 上游新步骤\n', 'utf8');
  await writeJson(path.join(officialDir, '_install.json'), { version: toVersion, published_at: 1, installed_at: Date.now() });
}

async function seedDuplicateSkill() {
  const { userSkillsDir } = await import('../../../../src/main/paths');
  const { writeJson } = await import('../../../../src/main/storage');
  const dir = path.join(userSkillsDir(UID), 'skill-scan-zzz-copy');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'SKILL.md'), '---\nname: 扫描验证技能\ndescription: synthetic\n---\n\n# body\n\n- 独有补充：先核对来源再交付。\n', 'utf8');
  await writeJson(path.join(dir, '_meta.json'), { cognition_owned: true, cognition_source: 'formed' });
}

describe('cognition scan single chain (ONTOLOGY.md + skill)', () => {
  it('covers every in-use asset with anchorId once and produces a native ontologyMdPatch archive proposal without writing', async () => {
    const seeded = await seed();
    const { readOntologyMd } = await import('../../../../src/main/features/cognition/ontology-md/store');
    const beforeVersion = readOntologyMd(UID, 'personal')!.parsed.meta.version;
    const { runCognitionScan } = await import('../../../../src/main/features/cognition/scan/service');
    const receipt = await runCognitionScan(UID, 'manual', { now: new Date('2026-11-12T01:00:00.000Z') });

    expect(receipt.status).toBe('completed');
    expect(receipt.snapshot).toMatchObject({ ontologyRecords: 2, skills: 1, conversations: 1, assets: 3 });
    expect(receipt.counts).toMatchObject({ workOrders: 3, noChange: 2, proposals: 1, failed: 0 });

    const assetKeys = receipt.workOrders.filter(order => order.asset)
      .map(order => `${order.asset!.kind}:${order.asset!.id}`);
    expect(new Set(assetKeys).size).toBe(3);
    expect(assetKeys.sort()).toEqual([
      `ontology:${seeded.rule0RefId}`,
      `ontology:${seeded.rule1RefId}`,
      'skill:skill-scan-owned',
    ].sort());

    const duplicate = receipt.workOrders.find(order => order.asset?.id === seeded.rule1RefId);
    expect(duplicate).toMatchObject({ conclusion: 'archive_delete', reason: 'duplicate_rule', proposalId: expect.stringMatching(/^csp-/) });
    expect(receipt.proposals).toHaveLength(1);
    expect(receipt.proposals[0]).toMatchObject({
      action: 'archive_delete',
      status: 'pending_review',
      target: { kind: 'ontology', id: seeded.rule1RefId, title: '交付验证副本', moduleId: 'personal', version: beforeVersion },
      ontologyMdPatch: {
        ontologyId: 'personal',
        expectedVersion: beforeVersion,
        mutation: { kind: 'deleteRule', ruleTitle: seeded.rule1AnchorId },
      },
    });
    expect(receipt.workOrders.find(order => order.asset?.id === seeded.rule0RefId)?.evidence.conversationIds)
      .toContain('gconv-scan');
    expect(readOntologyMd(UID, 'personal')!.parsed.meta.version).toBe(beforeVersion);
  });

  it('reuses an open proposal and does not rescan already covered conversations', async () => {
    const seeded = await seed();
    const { runCognitionScan, readCognitionScanStatus } = await import('../../../../src/main/features/cognition/scan/service');
    const first = await runCognitionScan(UID, 'manual', { now: new Date('2026-11-12T01:00:00.000Z') });
    expect(first.proposals).toHaveLength(1);

    const second = await runCognitionScan(UID, 'manual', { now: new Date('2026-11-12T02:00:00.000Z') });
    expect(second.status).toBe('completed');
    expect(second.snapshot.conversations).toBe(0);
    expect(second.counts.proposals).toBe(0);
    expect(second.workOrders.find(order => order.asset?.id === seeded.rule1RefId)?.proposalId)
      .toBe(first.proposals[0].id);

    const status = await readCognitionScanStatus(UID);
    expect(status.state.lastRunId).toBe(second.runId);
    expect(status.runtime.running).toBe(false);
    expect(status.lastRun?.runId).toBe(second.runId);
  });

  it('ignores a touched conversation that gained no new messages', async () => {
    await seed();
    const { runCognitionScan } = await import('../../../../src/main/features/cognition/scan/service');
    await runCognitionScan(UID, 'manual', { now: new Date('2026-11-12T01:00:00.000Z') });

    const { conversationLayout } = await import('../../../../src/main/util/project-layout');
    const { readJson, writeJson } = await import('../../../../src/main/storage');
    const layout = conversationLayout(UID, 'gconv-scan', null);
    const touched = '2026-11-12T02:30:00.000Z';
    const meta = await readJson<Record<string, unknown>>(layout.metaFile);
    await writeJson(layout.metaFile, { ...meta, updated_at: touched });
    const index = await readJson<unknown[]>(layout.indexFile);
    await writeJson(layout.indexFile, (Array.isArray(index) ? index : []).map((row) => (
      row && typeof row === 'object' && (row as Record<string, unknown>).conversation_id === 'gconv-scan'
        ? { ...(row as Record<string, unknown>), updated_at: touched }
        : row
    )));
    const { invalidateConversationCaches } = await import('../../../../src/main/features/chats');
    invalidateConversationCaches(UID);

    const second = await runCognitionScan(UID, 'manual', { now: new Date('2026-11-12T03:00:00.000Z') });
    expect(second.status).toBe('completed');
    expect(second.snapshot.conversations).toBe(0);
    expect(second.workOrders.filter(order => !order.asset)).toHaveLength(0);
  });

  it('applies an approved duplicate-rule archive proposal via ONTOLOGY.md mutateOntologyMd', async () => {
    const seeded = await seed();
    const { runCognitionScan, readCognitionScanStatus } = await import('../../../../src/main/features/cognition/scan/service');
    const { listOpenCognitionScanProposals, resolveCognitionScanProposal } = await import('../../../../src/main/features/cognition/scan/proposals');
    const first = await runCognitionScan(UID, 'manual', { now: new Date('2026-11-12T01:00:00.000Z') });
    const open = await listOpenCognitionScanProposals(UID);
    expect(open).toHaveLength(1);
    expect(open[0].id).toBe(first.proposals[0].id);

    const applied = await resolveCognitionScanProposal(UID, open[0].id, 'approve');
    expect(applied).toMatchObject({ status: 'applied', resolution: { decision: 'approve', actor: 'user' } });
    expect(applied.resolution?.ontologyRevision).toBe(4);

    const { readOntologyMd } = await import('../../../../src/main/features/cognition/ontology-md/store');
    const doc = readOntologyMd(UID, 'personal')!;
    expect(doc.parsed.rules.some(r => r.title === '交付验证副本')).toBe(false);
    expect(doc.parsed.rules.some(r => r.title === '交付验证')).toBe(true);

    const statusAfter = await readCognitionScanStatus(UID);
    expect(statusAfter.lastRun?.proposals.find(p => p.id === open[0].id)?.status).toBe('applied');

    const after = await runCognitionScan(UID, 'manual', { now: new Date('2026-11-12T03:00:00.000Z') });
    expect(after.snapshot.assets).toBe(2);
    expect(after.counts.proposals).toBe(0);
    expect(after.workOrders.some(order => order.asset?.id === seeded.rule1RefId)).toBe(false);
  });

  it('supports fallback md-rule archive_delete when ontologyMdPatch is omitted and rejects unsupported legacy creates', async () => {
    const seeded = await seed();
    const { writeCognitionScanProposal } = await import('../../../../src/main/features/cognition/scan/store');
    const { resolveCognitionScanProposal } = await import('../../../../src/main/features/cognition/scan/proposals');

    // Fallback md-rule archive_delete without ontologyMdPatch
    await writeCognitionScanProposal(UID, {
      id: 'csp-legacy-md-del',
      workOrderId: 'cwo-legacy-del',
      action: 'archive_delete',
      target: { kind: 'ontology', id: seeded.rule1RefId, title: '交付验证副本', moduleId: 'personal', version: 3 },
      targetVersion: 3,
      summary: '清理重复规则',
      evidence: { conversationIds: [], reviewIds: [], usageReceiptIds: [], structuralIssueKeys: [] },
      status: 'pending_review',
      createdAt: '2026-11-12T00:00:00.000Z',
    });
    const deleted = await resolveCognitionScanProposal(UID, 'csp-legacy-md-del', 'approve');
    expect(deleted.status).toBe('applied');
    const { readOntologyMd } = await import('../../../../src/main/features/cognition/ontology-md/store');
    expect(readOntologyMd(UID, 'personal')!.parsed.rules.some(r => r.title === '交付验证副本')).toBe(false);

    // Legacy 6-table createRecord (rule / entity / assertion) is explicitly rejected with unsupported_create.
    for (const kind of ['rule', 'entity', 'assertion'] as const) {
      const pid = `csp-legacy-create-${kind}`;
      await writeCognitionScanProposal(UID, {
        id: pid,
        workOrderId: `cwo-${kind}`,
        action: 'create',
        target: null,
        summary: `legacy ${kind}`,
        evidence: { conversationIds: [], reviewIds: [], usageReceiptIds: [], structuralIssueKeys: [] },
        createRecord: { kind, moduleId: 'mod-legacy', name: `legacy-${kind}` },
        status: 'pending_review',
        createdAt: '2026-11-12T00:00:00.000Z',
      });
      await expect(resolveCognitionScanProposal(UID, pid, 'approve')).rejects.toMatchObject({
        code: 'unsupported_create',
      });
    }

    // Legacy non-skill merge is rejected with unsupported_target.
    await writeCognitionScanProposal(UID, {
      id: 'csp-legacy-merge',
      workOrderId: 'cwo-merge',
      action: 'merge',
      target: { kind: 'ontology', id: seeded.rule0RefId, title: '交付验证', moduleId: 'personal', version: 4 },
      summary: 'legacy merge',
      evidence: { conversationIds: [], reviewIds: [], usageReceiptIds: [], structuralIssueKeys: [] },
      status: 'pending_review',
      createdAt: '2026-11-12T00:00:00.000Z',
    });
    await expect(resolveCognitionScanProposal(UID, 'csp-legacy-merge', 'approve')).rejects.toMatchObject({
      code: 'unsupported_target',
    });
  });

  it('routes a scan inbox item through the one inbox decision channel', async () => {
    await seed();
    const { runCognitionScan } = await import('../../../../src/main/features/cognition/scan/service');
    const first = await runCognitionScan(UID, 'manual', { now: new Date('2026-11-12T01:00:00.000Z') });
    const { resolveCognitionInboxItem } = await import('../../../../src/main/features/cognition/inbox-adapter');
    const result = await resolveCognitionInboxItem(UID, { id: `scan:${first.proposals[0].id}`, action: 'approve' });
    expect(result).toMatchObject({ ok: true, target: 'cognition_scan_proposal', status: 'applied' });
  });

  it('lets the model propose an md-rule archive only from supplied evidence', async () => {
    const seeded = await seed();
    const model = vi.fn(async () => JSON.stringify({
      decision: 'archive_delete',
      reason: '对话证据表明这条规则已经过时。',
      evidence: ['conversation:gconv-scan'],
    }));
    const { runCognitionScan } = await import('../../../../src/main/features/cognition/scan/service');
    const receipt = await runCognitionScan(UID, 'manual', {
      now: new Date('2026-11-12T01:00:00.000Z'),
      runModel: model,
      maxSemanticAssets: 2,
    });
    expect(model).toHaveBeenCalledTimes(1);
    const semantic = receipt.proposals.find(proposal => proposal.action === 'archive_delete'
      && proposal.target?.id === seeded.rule0RefId);
    expect(semantic).toMatchObject({
      evidenceLabels: ['conversation:gconv-scan'],
      status: 'pending_review',
      ontologyMdPatch: {
        ontologyId: 'personal',
        mutation: { kind: 'deleteRule', ruleTitle: seeded.rule0AnchorId },
      },
    });
  });

  it('rejects model evidence labels that were not supplied', async () => {
    const seeded = await seed();
    const model = vi.fn(async () => JSON.stringify({
      decision: 'archive_delete',
      reason: '无依据的模型结论。',
      evidence: ['conversation:not-supplied'],
    }));
    const { runCognitionScan } = await import('../../../../src/main/features/cognition/scan/service');
    const receipt = await runCognitionScan(UID, 'manual', {
      now: new Date('2026-11-12T01:00:00.000Z'),
      runModel: model,
      maxSemanticAssets: 2,
    });
    expect(receipt.proposals.some(proposal => proposal.target?.id === seeded.rule0RefId)).toBe(false);
    expect(receipt.workOrders.find(order => order.asset?.id === seeded.rule0RefId)?.reason)
      .toBe('semantic_unknown_evidence');
  });

  it('applies semantic modify patches for md-rule, md-entity, and md-concept via ontologyMdPatch', async () => {
    const seeded = await seed();
    const { entityRefId, conceptRefId } = await seedEntityAndConcept();
    const model = vi.fn(async () => JSON.stringify({
      decision: 'modify',
      reason: '对话证据要求补充截图与适用范围。',
      evidence: ['conversation:gconv-scan'],
      patch: { condition: '审计场景', requirement: '交付前必须包含验证段和截图。', exception: '草稿跳过' },
    }));
    const { runCognitionScan } = await import('../../../../src/main/features/cognition/scan/service');
    const { resolveCognitionScanProposal } = await import('../../../../src/main/features/cognition/scan/proposals');
    const receipt = await runCognitionScan(UID, 'manual', {
      now: new Date('2026-11-12T01:00:00.000Z'),
      runModel: model,
      maxSemanticAssets: 2,
    });
    const proposal = receipt.proposals.find(row => row.action === 'modify' && row.target?.id === seeded.rule0RefId);
    expect(proposal?.ontologyMdPatch).toMatchObject({
      ontologyId: 'personal',
      mutation: {
        kind: 'upsertRule',
        title: '交付验证',
        condition: '审计场景',
        body: '交付前必须包含验证段和截图。',
        exception: '草稿跳过',
      },
    });
    await expect(resolveCognitionScanProposal(UID, proposal!.id, 'approve', { actor: 'system' }))
      .rejects.toMatchObject({ code: 'approval_required' });
    const applied = await resolveCognitionScanProposal(UID, proposal!.id, 'approve');
    expect(applied.status).toBe('applied');
    const { readOntologyMd } = await import('../../../../src/main/features/cognition/ontology-md/store');
    const rule = readOntologyMd(UID, 'personal')!.parsed.rules.find(r => r.title === '交付验证')!;
    expect(rule.body).toBe('交付前必须包含验证段和截图。');
    expect(rule.condition).toBe('审计场景');
    expect(rule.exception).toBe('草稿跳过');

    // Entity and concept semantic modifications via judgeCognitionAsset
    const { judgeCognitionAsset } = await import('../../../../src/main/features/cognition/scan/semantic');
    const docVer = readOntologyMd(UID, 'personal')!.parsed.meta.version;
    const entityOutcome = await judgeCognitionAsset({
      userId: UID,
      order: {
        id: 'cwo-ent-1',
        asset: { kind: 'ontology', id: entityRefId, title: '张三', moduleId: 'personal', version: docVer },
        conclusion: 'no_change',
        reason: 'pending',
        evidence: { conversationIds: ['gconv-scan'], reviewIds: [], usageReceiptIds: [], structuralIssueKeys: [] },
        at: '2026-11-12T01:00:00.000Z',
      },
      entry: {
        ref: { kind: 'ontology', id: entityRefId, title: '张三', moduleId: 'personal', version: docVer },
        matchText: '张三 人员 项目成员',
        usageReceiptIds: [], reviewIds: [], structuralIssueKeys: [], ontologyKind: 'entity',
      },
      conversations: [{ id: 'gconv-scan', title: '扫描验证对话', messages: ['张三是项目负责人'] }],
      reviewEvidence: {},
      mergeTargets: [],
      existing: new Map(),
      at: '2026-11-12T01:00:00.000Z',
    }, async () => JSON.stringify({
      decision: 'modify',
      reason: '更新张三职责简介。',
      evidence: ['conversation:gconv-scan'],
      patch: { summary: '项目负责人' },
    }));
    expect(entityOutcome.proposal?.ontologyMdPatch?.mutation).toMatchObject({ kind: 'upsertEntity', name: '张三', summary: '项目负责人' });

    const conceptOutcome = await judgeCognitionAsset({
      userId: UID,
      order: {
        id: 'cwo-con-1',
        asset: { kind: 'ontology', id: conceptRefId, title: '验证门禁', moduleId: 'personal', version: docVer },
        conclusion: 'no_change',
        reason: 'pending',
        evidence: { conversationIds: ['gconv-scan'], reviewIds: [], usageReceiptIds: [], structuralIssueKeys: [] },
        at: '2026-11-12T01:00:00.000Z',
      },
      entry: {
        ref: { kind: 'ontology', id: conceptRefId, title: '验证门禁', moduleId: 'personal', version: docVer },
        matchText: '验证门禁 交付前的检查阶段',
        usageReceiptIds: [], reviewIds: [], structuralIssueKeys: [], ontologyKind: 'definition',
      },
      conversations: [{ id: 'gconv-scan', title: '扫描验证对话', messages: ['验证门禁包含静态与行为检查'] }],
      reviewEvidence: {},
      mergeTargets: [],
      existing: new Map(),
      at: '2026-11-12T01:00:00.000Z',
    }, async () => JSON.stringify({
      decision: 'modify',
      reason: '补充概念边界。',
      evidence: ['conversation:gconv-scan'],
      patch: { description: '交付前的静态与行为核验门禁', boundary: '仅适用于正式交付物' },
    }));
    expect(conceptOutcome.proposal?.ontologyMdPatch?.mutation).toMatchObject({
      kind: 'upsertConcept',
      name: '验证门禁',
      description: '交付前的静态与行为核验门禁',
      boundary: '仅适用于正式交付物',
    });
  });

  it('refuses an empty modify patch with semantic_patch_invalid', async () => {
    const seeded = await seed();
    const model = vi.fn(async () => JSON.stringify({
      decision: 'modify',
      reason: '空补丁。',
      evidence: ['conversation:gconv-scan'],
      patch: {},
    }));
    const { runCognitionScan } = await import('../../../../src/main/features/cognition/scan/service');
    const receipt = await runCognitionScan(UID, 'manual', {
      now: new Date('2026-11-12T01:00:00.000Z'),
      runModel: model,
      maxSemanticAssets: 2,
    });
    expect(receipt.proposals.some(row => row.action === 'modify' && row.target?.id === seeded.rule0RefId)).toBe(false);
    expect(receipt.workOrders.find(order => order.asset?.id === seeded.rule0RefId)?.reason).toBe('semantic_patch_invalid');
  });

  it('maps baseline version conflict on approval to baseline_changed and supersedes stale pending proposals on next scan', async () => {
    const seeded = await seed();
    const model = vi.fn(async () => JSON.stringify({
      decision: 'modify',
      reason: '对话证据要求补充例外。',
      evidence: ['conversation:gconv-scan'],
      patch: { exception: '人工确认的例外。' },
    }));
    const { runCognitionScan } = await import('../../../../src/main/features/cognition/scan/service');
    const { resolveCognitionScanProposal } = await import('../../../../src/main/features/cognition/scan/proposals');
    const first = await runCognitionScan(UID, 'manual', {
      now: new Date('2026-11-12T01:00:00.000Z'),
      runModel: model,
      maxSemanticAssets: 2,
    });
    const pending = first.proposals.find(proposal => proposal.action === 'modify' && proposal.target?.id === seeded.rule0RefId)!;

    // Bump ONTOLOGY.md version externally (v3 -> v4)
    const { mutateOntologyMd, readOntologyMd } = await import('../../../../src/main/features/cognition/ontology-md/store');
    await mutateOntologyMd(UID, 'personal', {
      kind: 'upsertRule',
      title: '交付验证',
      body: '交付前必须包含验证段。',
      exception: '外部提前写入的例外。',
    });
    expect(readOntologyMd(UID, 'personal')!.parsed.meta.version).toBe(4);

    // Direct approval hits baseline_changed without applying
    await expect(resolveCognitionScanProposal(UID, pending.id, 'approve')).rejects.toMatchObject({
      code: 'baseline_changed',
    });

    // Next scan checks targetVersion/expectedVersion and marks pending ontologyMdPatch proposal as superseded
    const second = await runCognitionScan(UID, 'manual', { now: new Date('2026-11-12T02:00:00.000Z') });
    const { readCognitionScanProposal } = await import('../../../../src/main/features/cognition/scan/store');
    expect((await readCognitionScanProposal(UID, pending.id))?.status).toBe('superseded');
    expect(second.proposals.some(row => row.id === pending.id)).toBe(false);
    expect(second.workOrders.find(order => order.asset?.id === seeded.rule0RefId)?.reason).toBe('proposal_superseded');
    await expect(resolveCognitionScanProposal(UID, pending.id, 'approve')).rejects.toMatchObject({ code: 'proposal_not_pending' });
  });

  it('extracts new ONTOLOGY.md rule, entity, and concept from unmatched conversations and applies after approval', async () => {
    await seed();
    await seedUnmatchedConversation('gconv-new-rule', '以后做报表都要加一列环比。');
    await seedUnmatchedConversation('gconv-new-entity', '李四负责核对季度报表。');
    await seedUnmatchedConversation('gconv-new-concept', '口径冻结是指报表发布前禁止改计算公式。');

    const model = vi.fn(async ({ message }: { message: string }) => {
      const payload = JSON.parse(message) as { conversation?: { id?: string } };
      const cid = payload.conversation?.id;
      if (cid === 'gconv-new-rule') {
        return JSON.stringify({
          decision: 'create',
          reason: '用户明确提出以后做报表都要加环比。',
          evidence: ['conversation:gconv-new-rule'],
          ontologyId: 'personal',
          mutation: { kind: 'upsertRule', title: '报表环比', condition: '做报表时', body: '做报表时都要加一列环比。' },
        });
      }
      if (cid === 'gconv-new-entity') {
        return JSON.stringify({
          decision: 'create',
          reason: '用户说明了李四的职责。',
          evidence: ['conversation:gconv-new-entity'],
          ontologyId: 'personal',
          mutation: { kind: 'upsertEntity', name: '李四', entityType: '人员', summary: '负责核对季度报表' },
        });
      }
      if (cid === 'gconv-new-concept') {
        return JSON.stringify({
          decision: 'create',
          reason: '用户定义了口径冻结概念。',
          evidence: ['conversation:gconv-new-concept'],
          ontologyId: 'personal',
          mutation: { kind: 'upsertConcept', name: '口径冻结', description: '报表发布前禁止改计算公式', boundary: '仅针对正式对外报表' },
        });
      }
      return JSON.stringify({ decision: 'no_change', reason: '无新增。' });
    });

    const { runCognitionScan } = await import('../../../../src/main/features/cognition/scan/service');
    const { resolveCognitionScanProposal } = await import('../../../../src/main/features/cognition/scan/proposals');
    const receipt = await runCognitionScan(UID, 'manual', {
      now: new Date('2026-11-12T01:00:00.000Z'),
      runModel: model,
      maxSemanticAssets: 0,
      maxSemanticCreates: 5,
    });
    const creates = receipt.proposals.filter(proposal => proposal.action === 'create');
    expect(creates).toHaveLength(3);
    for (const proposal of creates) {
      expect(proposal.ontologyMdPatch?.ontologyId).toBe('personal');
      // Sequential approval: first bumps version, subsequent ones test fresh or bumped version; update expectedVersion or verify baseline_changed?
      // Wait: all 3 were drafted against v3, so approving #1 bumps personal to v4, meaning #2/#3 would hit baseline_changed unless rebased.
    }
    // Approve the rule create first (v3 -> v4), verify it landed in ONTOLOGY.md!
    const ruleCreate = creates.find(p => p.ontologyMdPatch?.mutation.kind === 'upsertRule')!;
    const appliedRule = await resolveCognitionScanProposal(UID, ruleCreate.id, 'approve');
    expect(appliedRule.status).toBe('applied');
    const { readOntologyMd } = await import('../../../../src/main/features/cognition/ontology-md/store');
    expect(readOntologyMd(UID, 'personal')!.parsed.rules.some(r => r.title === '报表环比')).toBe(true);

    // Approving a second create drafted against v3 hits baseline_changed because v4 is now live.
    const entityCreate = creates.find(p => p.ontologyMdPatch?.mutation.kind === 'upsertEntity')!;
    await expect(resolveCognitionScanProposal(UID, entityCreate.id, 'approve')).rejects.toMatchObject({
      code: 'baseline_changed',
    });
  });

  it('repairs an invalid evidence label once instead of dropping the judgment', async () => {
    const seeded = await seed();
    const model = vi.fn()
      .mockResolvedValueOnce(JSON.stringify({
        decision: 'archive_delete', reason: '第一次引用了不存在的证据。', evidence: ['conversation:not-supplied'],
      }))
      .mockResolvedValueOnce(JSON.stringify({
        decision: 'archive_delete', reason: '第二次改用本单证据。', evidence: ['conversation:gconv-scan'],
      }));
    const { runCognitionScan } = await import('../../../../src/main/features/cognition/scan/service');
    const receipt = await runCognitionScan(UID, 'manual', {
      now: new Date('2026-11-12T01:00:00.000Z'),
      runModel: model,
      maxSemanticAssets: 2,
    });
    expect(model).toHaveBeenCalledTimes(2);
    expect(receipt.proposals.find(proposal => proposal.target?.id === seeded.rule0RefId)?.summary)
      .toContain('第二次改用本单证据');
  });

  it('extracts a JSON object even when the model adds prose', async () => {
    const seeded = await seed();
    const model = vi.fn(async () => '结论如下：\n```json\n{"decision":"no_change","reason":"证据不足，保持现状。"}\n```\n完成。');
    const { runCognitionScan } = await import('../../../../src/main/features/cognition/scan/service');
    const receipt = await runCognitionScan(UID, 'manual', {
      now: new Date('2026-11-12T01:00:00.000Z'),
      runModel: model,
      maxSemanticAssets: 2,
    });
    expect(model).toHaveBeenCalledTimes(1);
    expect(receipt.workOrders.find(order => order.asset?.id === seeded.rule0RefId)?.reason)
      .toBe('semantic_no_change');
  });

  it('removes a cognition skill after an approved archive proposal', async () => {
    await seed();
    await seedSkillReview();
    const model = vi.fn(async ({ message }: { message: string }) => {
      const input = JSON.parse(message) as { asset?: { kind?: string } };
      if (input.asset?.kind === 'skill') {
        return JSON.stringify({
          decision: 'archive_delete', reason: '复盘显示该技能已被替代。', evidence: ['review:ksr-skill-scan'],
        });
      }
      return JSON.stringify({ decision: 'no_change', reason: '保持现状。' });
    });
    const { runCognitionScan } = await import('../../../../src/main/features/cognition/scan/service');
    const { resolveCognitionScanProposal } = await import('../../../../src/main/features/cognition/scan/proposals');
    const receipt = await runCognitionScan(UID, 'manual', {
      now: new Date('2026-11-12T01:00:00.000Z'),
      runModel: model,
      maxSemanticAssets: 2,
    });
    const proposal = receipt.proposals.find(row => row.action === 'archive_delete' && row.target?.kind === 'skill');
    expect(proposal).toMatchObject({ target: { id: 'skill-scan-owned' } });
    const applied = await resolveCognitionScanProposal(UID, proposal!.id, 'approve');
    expect(applied.status).toBe('applied');
    const { readSkillCognitionMetaForUser } = await import('../../../../src/main/features/skills');
    expect(readSkillCognitionMetaForUser(UID, 'skill-scan-owned').cognitionOwned).toBe(false);
  });

  it('promotes a bounded SKILL patch through the existing gates after approval', async () => {
    await seed();
    await seedSkillReview();
    const model = vi.fn(async ({ message }: { message: string }) => {
      const input = JSON.parse(message) as { asset?: { kind?: string } };
      if (input.asset?.kind === 'skill') {
        return JSON.stringify({
          decision: 'modify',
          reason: '复盘要求补充新步骤。',
          evidence: ['review:ksr-skill-scan'],
          skillPatch: { file: 'SKILL.md', find: '# body', replace: '# body\n\n- 新步骤' },
        });
      }
      return JSON.stringify({ decision: 'no_change', reason: '保持现状。' });
    });
    const { runCognitionScan } = await import('../../../../src/main/features/cognition/scan/service');
    const { resolveCognitionScanProposal } = await import('../../../../src/main/features/cognition/scan/proposals');
    const receipt = await runCognitionScan(UID, 'manual', {
      now: new Date('2026-11-12T01:00:00.000Z'),
      runModel: model,
      maxSemanticAssets: 2,
    });
    const proposal = receipt.proposals.find(row => row.action === 'modify' && row.target?.kind === 'skill');
    expect(proposal).toMatchObject({
      skillPatch: { file: 'SKILL.md', find: '# body' },
    });
    const applied = await resolveCognitionScanProposal(UID, proposal!.id, 'approve', {
      scan: async () => ({ blocked: false }),
    });
    expect(applied).toMatchObject({ status: 'applied', resolution: { reason: 'skill_patch_promoted' } });
    const { userSkillsDir } = await import('../../../../src/main/paths');
    expect(fs.readFileSync(path.join(userSkillsDir(UID), 'skill-scan-owned', 'SKILL.md'), 'utf8'))
      .toContain('- 新步骤');
  });

  it('integrates an upstream update through the gates and advances the fork baseline', async () => {
    await seed();
    await seedUpstreamUpdate('1.0.0', '2.0.0');
    const { readCognitionAssetSnapshot } = await import('../../../../src/main/features/cognition/scan/snapshot');
    const snapshot = await readCognitionAssetSnapshot(UID);
    const entry = snapshot.entries.find(row => row.ref.id === 'skill-scan-owned');
    expect(entry?.upstreamUpdate).toMatchObject({
      contentId: UPSTREAM_CONTENT_ID, fromVersion: '1.0.0', toVersion: '2.0.0',
    });

    const model = vi.fn(async ({ message }: { message: string }) => {
      const input = JSON.parse(message) as { asset?: { kind?: string }; upstream?: { toVersion?: string } };
      if (input.asset?.kind === 'skill' && input.upstream) {
        return JSON.stringify({
          decision: 'modify',
          reason: '上游新增步骤，整合进副本并保留副本结构。',
          evidence: [`structural:upstream_update:${UPSTREAM_CONTENT_ID}`],
          skillPatch: { file: 'SKILL.md', find: '# body', replace: '# body\n\n- 上游新步骤（整合）' },
        });
      }
      return JSON.stringify({ decision: 'no_change', reason: '保持现状。' });
    });
    const { runCognitionScan } = await import('../../../../src/main/features/cognition/scan/service');
    const { resolveCognitionScanProposal } = await import('../../../../src/main/features/cognition/scan/proposals');
    const receipt = await runCognitionScan(UID, 'manual', {
      now: new Date('2026-11-12T01:00:00.000Z'), runModel: model, maxSemanticAssets: 2,
    });
    const proposal = receipt.proposals.find(row => row.action === 'modify' && row.target?.kind === 'skill' && row.upstream);
    expect(proposal).toMatchObject({
      upstream: { contentId: UPSTREAM_CONTENT_ID, fromVersion: '1.0.0', toVersion: '2.0.0' },
      skillPatch: { file: 'SKILL.md', find: '# body' },
      status: 'pending_review',
    });
    const applied = await resolveCognitionScanProposal(UID, proposal!.id, 'approve', {
      scan: async () => ({ blocked: false }),
    });
    expect(applied).toMatchObject({
      status: 'applied', resolution: { reason: `upstream_integrated:${UPSTREAM_CONTENT_ID}@2.0.0` },
    });
    const { userSkillsDir } = await import('../../../../src/main/paths');
    expect(fs.readFileSync(path.join(userSkillsDir(UID), 'skill-scan-owned', 'SKILL.md'), 'utf8'))
      .toContain('- 上游新步骤（整合）');
    const { readSkillForkedFromForUser } = await import('../../../../src/main/features/skills');
    expect(readSkillForkedFromForUser(UID, 'skill-scan-owned')).toEqual({ content_id: UPSTREAM_CONTENT_ID, version: '2.0.0' });
  });

  it('two-homes skill items carry fork source and upstream pending', async () => {
    await seed();
    await seedUpstreamUpdate('1.0.0', '2.0.0');
    const { readTwoHomes } = await import('../../../../src/main/features/cognition/two-homes');
    const result = await readTwoHomes(UID, { home: 'skill' });
    const item = result.items.find(row => row.id === 'skill-scan-owned');
    expect(item?.forkedFrom).toMatchObject({ contentId: UPSTREAM_CONTENT_ID, version: '1.0.0', source: 'marketplace' });
    expect(item?.upstreamPending).toEqual({ fromVersion: '1.0.0', toVersion: '2.0.0' });
  });

  it('advances the fork baseline when the upstream update is judged no_change', async () => {
    await seed();
    await seedUpstreamUpdate('1.0.0', '2.0.0');
    const model = vi.fn(async () => JSON.stringify({ decision: 'no_change', reason: '上游变更已覆盖，无需整合。' }));
    const { runCognitionScan } = await import('../../../../src/main/features/cognition/scan/service');
    const receipt = await runCognitionScan(UID, 'manual', {
      now: new Date('2026-11-12T01:00:00.000Z'), runModel: model, maxSemanticAssets: 2,
    });
    expect(receipt.proposals.some(row => row.upstream)).toBe(false);
    const { readSkillForkedFromForUser } = await import('../../../../src/main/features/skills');
    expect(readSkillForkedFromForUser(UID, 'skill-scan-owned')).toEqual({ content_id: UPSTREAM_CONTENT_ID, version: '2.0.0' });
    const { readCognitionAssetSnapshot } = await import('../../../../src/main/features/cognition/scan/snapshot');
    const snapshot = await readCognitionAssetSnapshot(UID);
    expect(snapshot.entries.find(row => row.ref.id === 'skill-scan-owned')?.upstreamUpdate).toBeUndefined();
  });

  it('does not flag an upstream integration when the original has not advanced', async () => {
    await seed();
    await seedUpstreamUpdate('2.0.0', '2.0.0');
    const { readCognitionAssetSnapshot } = await import('../../../../src/main/features/cognition/scan/snapshot');
    const snapshot = await readCognitionAssetSnapshot(UID);
    const entry = snapshot.entries.find(row => row.ref.id === 'skill-scan-owned');
    expect(entry?.upstreamUpdate).toBeUndefined();
    expect(entry?.structuralIssueKeys.some(key => key.startsWith('upstream_update:'))).toBe(false);
  });

  it('merges the duplicate skill body into the keeper and removes the duplicate after approval', async () => {
    await seed();
    await seedDuplicateSkill();
    const { runCognitionScan } = await import('../../../../src/main/features/cognition/scan/service');
    const { resolveCognitionScanProposal } = await import('../../../../src/main/features/cognition/scan/proposals');
    const runModel = vi.fn(async () => JSON.stringify({
      decision: 'merge',
      reason: '两个技能同名同描述；把副本独有步骤并入保留方。',
      evidence: ['structural:duplicate_skill:skill-scan-owned'],
      mergeTargetId: 'skill-scan-owned',
      skillPatch: { file: 'SKILL.md', find: '# body', replace: '# body\n\n- 独有补充：先核对来源再交付。' },
    }));
    const receipt = await runCognitionScan(UID, 'manual', { now: new Date('2026-11-12T01:00:00.000Z'), runModel });
    const proposal = receipt.proposals.find(row => row.action === 'merge'
      && row.target?.kind === 'skill' && row.target.id === 'skill-scan-zzz-copy');
    expect(proposal).toMatchObject({
      action: 'merge',
      mergeInto: { kind: 'skill', id: 'skill-scan-owned' },
      status: 'pending_review',
    });
    expect(proposal!.skillPatch?.find).toBe('# body');

    const applied = await resolveCognitionScanProposal(UID, proposal!.id, 'approve', {
      scan: async () => ({ blocked: false }),
    });
    expect(applied).toMatchObject({ status: 'applied', resolution: { reason: 'skill_body_merged_into:skill-scan-owned' } });
    const { userSkillsDir } = await import('../../../../src/main/paths');
    expect(fs.readFileSync(path.join(userSkillsDir(UID), 'skill-scan-owned', 'SKILL.md'), 'utf8'))
      .toContain('独有补充：先核对来源再交付');
    const { readSkillCognitionMetaForUser } = await import('../../../../src/main/features/skills');
    expect(readSkillCognitionMetaForUser(UID, 'skill-scan-zzz-copy').cognitionOwned).toBe(false);
    expect(readSkillCognitionMetaForUser(UID, 'skill-scan-owned').cognitionOwned).toBe(true);
  });

  it('proposes a new skill from an unmatched conversation and creates it after approval', async () => {
    await seed();
    await seedUnmatchedConversation();
    const { runCognitionScan } = await import('../../../../src/main/features/cognition/scan/service');
    const { resolveCognitionScanProposal } = await import('../../../../src/main/features/cognition/scan/proposals');
    const runModel = vi.fn(async ({ systemPrompt }: { systemPrompt: string }) => (
      String(systemPrompt).includes('reusable multi-step skill')
        ? JSON.stringify({
          decision: 'create',
          reason: '对话给出一套可复用的报表做法。',
          evidence: ['conversation:gconv-new-rule'],
          item: {
            kind: 'skill',
            skillId: 'report-method',
            name: '报表做法',
            description: '季度报表的固定整理流程',
            body: '1. 导出原始明细。\n2. 按部门汇总。\n3. 汇总表右端加一列环比。\n4. 备注口径与数据截止日。',
          },
        })
        : JSON.stringify({ decision: 'no_change', reason: 'no adjustment needed' })
    ));
    const receipt = await runCognitionScan(UID, 'manual', { now: new Date('2026-11-12T01:00:00.000Z'), runModel });
    const proposal = receipt.proposals.find(row => row.action === 'create' && row.createRecord?.kind === 'skill');
    expect(proposal).toBeTruthy();
    expect(proposal!.createRecord).toMatchObject({ skillId: 'report-method', name: '报表做法' });

    const applied = await resolveCognitionScanProposal(UID, proposal!.id, 'approve');
    expect(applied).toMatchObject({ status: 'applied', resolution: { reason: 'skill_created_from_scan:report-method' } });
    const { userSkillsDir } = await import('../../../../src/main/paths');
    expect(fs.readFileSync(path.join(userSkillsDir(UID), 'report-method', 'SKILL.md'), 'utf8'))
      .toContain('环比');
    const { readSkillCognitionMetaForUser } = await import('../../../../src/main/features/skills');
    expect(readSkillCognitionMetaForUser(UID, 'report-method').cognitionOwned).toBe(true);
  });

  it('returns a held receipt for scheduled nightly scan when background learning is off, while allowing manual scan', async () => {
    await seed();
    const settings = await import('../../../../src/main/features/recall/capture-settings');
    await settings.updateRecallCaptureSettings(UID, { enabled: false });
    const { runCognitionScan } = await import('../../../../src/main/features/cognition/scan/service');
    const nightlyReceipt = await runCognitionScan(UID, 'nightly', { now: new Date('2026-11-12T01:00:00.000Z') });
    expect(nightlyReceipt.status).toBe('held');
    expect(nightlyReceipt.reason).toBe('background_learning_disabled');
    expect(nightlyReceipt.workOrders).toHaveLength(0);

    const manualReceipt = await runCognitionScan(UID, 'manual', { now: new Date('2026-11-12T01:00:00.000Z') });
    expect(manualReceipt.status).toBe('completed');
    expect(manualReceipt.workOrders.length).toBeGreaterThan(0);
  });

  it('triggers circuit breaker and preserves lastConversationAt watermark when model calls fail', async () => {
    await seed();
    const { runCognitionScan } = await import('../../../../src/main/features/cognition/scan/service');
    const { readCognitionScanState } = await import('../../../../src/main/features/cognition/scan/store');
    const failingModel = vi.fn(async () => { throw new Error('provider 503'); });
    const receipt = await runCognitionScan(UID, 'manual', {
      now: new Date('2026-11-12T01:00:00.000Z'),
      runModel: failingModel,
      maxSemanticAssets: 5,
    });
    expect(receipt.status).toBe('partial');
    expect(receipt.counts.failed).toBeGreaterThan(0);
    expect(receipt.reason).toBe('semantic_model_failed');
    const state = await readCognitionScanState(UID);
    expect(state?.lastConversationAt).toBeUndefined();
  });

  it('tracks checked conversations across truncated create runs so subsequent scans progress without looping', async () => {
    await seed();
    const { conversationLayout } = await import('../../../../src/main/util/project-layout');
    const { readJson, writeJson, appendJsonlAtomic } = await import('../../../../src/main/storage');
    const cids = ['gconv-batch-1', 'gconv-batch-2', 'gconv-batch-3', 'gconv-batch-4'];
    for (let i = 0; i < cids.length; i += 1) {
      const cid = cids[i];
      const ts = `2026-11-12T00:0${i}:00.000Z`;
      const layout = conversationLayout(UID, cid, null);
      const conversation = {
        ownerId: UID, conversation_id: cid, title: `批次对话${i}`, kind: 'normal', agent_id: '', skill_id: '',
        session_id: `gconv-${cid}`, created_at: ts, updated_at: ts,
      };
      const existing = await readJson<unknown[]>(layout.indexFile);
      await writeJson(layout.indexFile, [...(Array.isArray(existing) ? existing : []), conversation]);
      await writeJson(layout.metaFile, conversation);
      await appendJsonlAtomic(layout.messageFile, {
        id: `msg-${cid}`, ts, from: 'user', to: ['commander'], text: `普通闲聊记录 ${i}，无固定规范`,
      });
    }
    const { runCognitionScan } = await import('../../../../src/main/features/cognition/scan/service');
    const { readCognitionScanState } = await import('../../../../src/main/features/cognition/scan/store');
    const seenIds: string[] = [];
    const noChangeModel = vi.fn(async ({ message }: { systemPrompt: string; message: string }) => {
      const match = message.match(/gconv-batch-\d/);
      if (match) seenIds.push(match[0]);
      return JSON.stringify({ decision: 'no_change', reason: '无长期规范', evidence: [] });
    });

    const first = await runCognitionScan(UID, 'manual', {
      now: new Date('2026-11-12T01:00:00.000Z'),
      runModel: noChangeModel,
      maxSemanticAssets: 0,
      maxSemanticCreates: 2,
    });
    expect(first.status).toBe('partial');
    expect(first.reason).toBe('scan_budget_truncated');
    expect(seenIds).toHaveLength(2);
    const stateAfterFirst = await readCognitionScanState(UID);
    expect(stateAfterFirst?.lastConversationAt).toBeUndefined();
    expect(Object.keys(stateAfterFirst?.scannedCreateConversations || {})).toHaveLength(2);

    const second = await runCognitionScan(UID, 'manual', {
      now: new Date('2026-11-12T02:00:00.000Z'),
      runModel: noChangeModel,
      maxSemanticAssets: 0,
      maxSemanticCreates: 2,
    });
    expect(second.status).toBe('completed');
    expect(seenIds).toHaveLength(4);
    expect(new Set(seenIds).size).toBe(4);
    const stateAfterSecond = await readCognitionScanState(UID);
    expect(stateAfterSecond?.lastConversationAt).toBe('2026-11-12T02:00:00.000Z');
    expect(stateAfterSecond?.scannedCreateConversations).toBeUndefined();
  });

  it('uses RunTrace signals in runCognitionScan to prioritize distressed conversations and pass executionTraceSignal', async () => {
    await seed();
    const { conversationLayout } = await import('../../../../src/main/util/project-layout');
    const { readJson, writeJson, appendJsonlAtomic } = await import('../../../../src/main/storage');
    const { appendRunTrace } = await import('../../../../src/main/features/kstar/run-trace-store');

    for (const [cid, ts] of [['gconv-quiet', '2026-11-12T00:01:00.000Z'], ['gconv-hot', '2026-11-12T00:02:00.000Z']] as const) {
      const layout = conversationLayout(UID, cid, null);
      const conversation = {
        ownerId: UID, conversation_id: cid, title: `对话 ${cid}`, kind: 'normal', agent_id: '', skill_id: '',
        session_id: `gconv-${cid}`, created_at: ts, updated_at: ts,
      };
      const existing = await readJson<unknown[]>(layout.indexFile);
      await writeJson(layout.indexFile, [...(Array.isArray(existing) ? existing : []), conversation]);
      await writeJson(layout.metaFile, conversation);
      await appendJsonlAtomic(layout.messageFile, { id: `msg-${cid}`, ts, from: 'user', to: ['commander'], text: '以后报表导出按模板走' });
    }
    await appendRunTrace(UID, {
      schemaVersion: 1,
      ownerId: UID,
      id: 'rt-hot-reject',
      kind: 'user_reaction',
      cid: 'gconv-hot',
      ts: '2026-11-12T00:05:00.000Z',
      reaction: 'rejected',
    });

    const { runCognitionScan } = await import('../../../../src/main/features/cognition/scan/service');
    const payloads: Array<Record<string, any>> = [];
    const model = vi.fn(async ({ message }: { systemPrompt: string; message: string }) => {
      payloads.push(JSON.parse(message));
      return JSON.stringify({ decision: 'no_change', reason: '暂不沉淀', evidence: [] });
    });

    await runCognitionScan(UID, 'manual', {
      now: new Date('2026-11-12T01:00:00.000Z'),
      runModel: model,
      maxSemanticAssets: 0,
      maxSemanticCreates: 1,
    });

    expect(payloads).toHaveLength(1);
    expect(payloads[0].conversation.id).toBe('gconv-hot');
    expect(payloads[0].executionTraceSignal).toContain('用户负反馈 1 次');
  });

  it('emits advisory volume_exceeded:<id> structuralIssueKeys when ONTOLOGY.md exceeds 50 rules or 24,000 chars without auto-deleting rules', async () => {
    const { createOntologyMd, readOntologyMd } = await import('../../../../src/main/features/cognition/ontology-md/store');
    const { ONTOLOGY_MD_SOFT_MAX_RULES } = await import('../../../../src/main/features/cognition/ontology-md/model');
    const manyRules = Array.from(
      { length: ONTOLOGY_MD_SOFT_MAX_RULES + 2 },
      (_, i) => `### 规则条款-${String(i + 1).padStart(2, '0')}\n保持条目独立 ${i + 1}。`,
    ).join('\n\n');

    await createOntologyMd(UID, {
      id: 'oversized-ont',
      title: '体积超限测试本体',
      scope: 'personal',
      access: 'task',
      markdown: [
        '---',
        'id: oversized-ont',
        'title: 体积超限测试本体',
        'scope: personal',
        'access: task',
        'status: active',
        'version: 1',
        '---',
        '',
        '## 规则',
        '',
        manyRules,
      ].join('\n'),
    });

    const { readCognitionAssetSnapshot } = await import('../../../../src/main/features/cognition/scan/snapshot');
    const { buildCognitionWorkOrders } = await import('../../../../src/main/features/cognition/scan/work-orders');
    const snapshot = await readCognitionAssetSnapshot(UID);
    const volStat = snapshot.ontologyDocs?.find((d) => d.id === 'oversized-ont');
    expect(volStat?.overRules).toBe(true);
    const firstOversizedRule = snapshot.entries.find((e) => e.ref.moduleId === 'oversized-ont');
    expect(firstOversizedRule?.structuralIssueKeys).toContain('volume_exceeded:oversized-ont');

    const plan = buildCognitionWorkOrders({
      userId: UID,
      runId: 'scan-vol-1',
      at: '2026-12-14T02:00:00.000Z',
      assets: snapshot.entries,
      conversations: [],
      previousProposals: [],
      ontologyDocs: snapshot.ontologyDocs,
    });
    const advisoryOrders = plan.workOrders.filter((o) => o.evidence.structuralIssueKeys.includes('volume_exceeded:oversized-ont'));
    expect(advisoryOrders.length).toBeGreaterThan(0);
    expect(advisoryOrders.some((o) => o.reason === 'volume_exceeded_advisory')).toBe(true);

    // Run scan with all-no_change model -> zero auto-deletes on rules
    const { runCognitionScan } = await import('../../../../src/main/features/cognition/scan/service');
    const model = vi.fn(async () => JSON.stringify({ decision: 'no_change', reason: '暂不自动删减规则。', evidence: [] }));
    const receipt = await runCognitionScan(UID, 'manual', {
      now: new Date('2026-12-14T02:00:00.000Z'),
      runModel: model,
      maxSemanticAssets: 2,
      maxSemanticCreates: 0,
    });
    expect(receipt.proposals.filter((p) => p.action === 'archive_delete' && p.target?.id?.includes('oversized-ont'))).toHaveLength(0);
    expect(readOntologyMd(UID, 'oversized-ont')?.parsed.rules).toHaveLength(ONTOLOGY_MD_SOFT_MAX_RULES + 2);
  });

  it('wires localIntentRouter in runCognitionScan -> selectSemanticCreateOrders -> rankCreateOrdersByInfoGain to suppress one-off chatter and prioritize recurring corrections', async () => {
    const { userLocalConfigDir } = await import('../../../../src/main/paths');
    const localCfg = userLocalConfigDir(UID);
    fs.mkdirSync(localCfg, { recursive: true });
    fs.writeFileSync(
      path.join(localCfg, 'p3-feature-flags.json'),
      JSON.stringify({ flags: { localIntentRouter: true } }),
      'utf8',
    );

    const { createOntologyMd } = await import('../../../../src/main/features/cognition/ontology-md/store');
    await createOntologyMd(UID, {
      id: 'personal',
      title: '扫描过滤验证',
      scope: 'personal',
      access: 'task',
    });

    const { conversationLayout } = await import('../../../../src/main/util/project-layout');
    const { readJson, writeJson, appendJsonlAtomic } = await import('../../../../src/main/storage');
    const convs = [
      { id: 'gconv-transient-1', title: '临时查询', ts: '2026-11-12T00:01:00.000Z', msg: '就这一次，帮我查一下今天北京天气' },
      { id: 'gconv-recur-a', title: '纠偏会话A', ts: '2026-11-12T00:02:00.000Z', msg: '以后版本周报统一用 Markdown 表格并标明风险负责人' },
      { id: 'gconv-recur-b', title: '纠偏会话B', ts: '2026-11-12T00:03:00.000Z', msg: '记住不要再写纯文本，版本周报必须用 Markdown 表格并标明风险负责人' },
    ];
    for (const c of convs) {
      const layout = conversationLayout(UID, c.id, null);
      const conversation = {
        ownerId: UID,
        conversation_id: c.id,
        title: c.title,
        kind: 'normal',
        agent_id: '',
        skill_id: '',
        session_id: `gconv-${c.id}`,
        created_at: c.ts,
        updated_at: c.ts,
      };
      const existing = await readJson<unknown[]>(layout.indexFile);
      await writeJson(layout.indexFile, [...(Array.isArray(existing) ? existing : []), conversation]);
      await writeJson(layout.metaFile, conversation);
      await appendJsonlAtomic(layout.messageFile, {
        id: `msg-${c.id}`,
        ts: c.ts,
        from: 'user',
        to: ['commander'],
        text: c.msg,
      });
    }

    const { runCognitionScan } = await import('../../../../src/main/features/cognition/scan/service');
    const scannedCids: string[] = [];
    const model = vi.fn(async ({ message }: { systemPrompt: string; message: string }) => {
      const payload = JSON.parse(message) as { conversation?: { id?: string } };
      if (payload.conversation?.id) scannedCids.push(payload.conversation.id);
      return JSON.stringify({ decision: 'no_change', reason: '记录扫描顺序', evidence: [] });
    });

    await runCognitionScan(UID, 'manual', {
      now: new Date('2026-11-12T01:00:00.000Z'),
      runModel: model,
      maxSemanticAssets: 0,
      maxSemanticCreates: 1,
    });

    expect(scannedCids).toHaveLength(1);
    expect(scannedCids[0]).not.toBe('gconv-transient-1');
    expect(['gconv-recur-a', 'gconv-recur-b']).toContain(scannedCids[0]);
  });
});
