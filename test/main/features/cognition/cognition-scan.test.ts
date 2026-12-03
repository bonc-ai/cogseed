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
  // 技能包创建模板读语言偏好，需要激活用户上下文。
  const users = await import('../../../../src/main/features/users');
  users.activateUser(UID);
});

afterEach(() => {
  if (previous === undefined) delete process.env.COGSEED_WORKSPACE_ROOT;
  else process.env.COGSEED_WORKSPACE_ROOT = previous;
  fs.rmSync(root, { recursive: true, force: true });
});

async function seed() {
  const bridge = await import('../../../../src/main/features/cognition_bridge');
  await bridge.replaceCognitionSources(UID, {
    mode: 'unified',
    revision: 1,
    records: { 'ability-assets': {}, candidates: {} },
    po: { groups: [], trash: [] },
    pendingProjection: false,
    migratedAt: '2026-11-12T00:00:00.000Z',
  });
  const ontology = await import('../../../../src/main/features/cognition/ontology/service');
  await ontology.commitOntologyCommand(UID, {
    commandId: 'scan-module',
    expectedRevision: 0,
    actions: [{
      intent: 'create',
      recordId: 'mod-scan',
      sourceLabel: 'synthetic scan fixture',
      record: { kind: 'module', name: '扫描验证', description: 'synthetic', scope: { kind: 'personal' }, access: 'task' },
    }],
  });
  for (const [index, name] of ['交付验证', '交付验证副本'].entries()) {
    await ontology.commitOntologyCommand(UID, {
      commandId: `scan-rule-${index}`,
      expectedRevision: index + 1,
      actions: [{
        intent: 'create',
        recordId: `rule-scan-${index}`,
        sourceLabel: 'synthetic scan fixture',
        record: {
          kind: 'rule', moduleId: 'mod-scan', name, requirement: '交付前必须包含验证段。',
          strength: 'required', condition: null, effect: { kind: 'note' }, exception: '',
        },
      }],
    });
  }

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
}

async function seedDuplicateEntities() {
  const ontology = await import('../../../../src/main/features/cognition/ontology/service');
  await ontology.commitOntologyCommand(UID, {
    commandId: 'scan-person-type',
    expectedRevision: 3,
    actions: [{
      intent: 'create',
      recordId: 'def-person-scan',
      sourceLabel: 'synthetic scan fixture',
      record: {
        kind: 'definition', moduleId: 'mod-scan', name: '人员类型', description: '', definitionKind: 'type',
        subjectTypes: [], objectTypes: [], valueType: 'text', cardinality: 'one', cardinalityAnchor: 'subject',
        access: 'task',
      },
    }],
  });
  for (const [index, id] of ['entity-scan-a', 'entity-scan-b'].entries()) {
    await ontology.commitOntologyCommand(UID, {
      commandId: `scan-entity-${index}`,
      expectedRevision: 4 + index,
      actions: [{
        intent: 'create',
        recordId: id,
        sourceLabel: 'synthetic scan fixture',
        record: {
          kind: 'entity', moduleId: 'mod-scan', typeId: 'def-person-scan', name: '张三',
          description: '', aliases: [], identityStatus: 'confirmed', access: 'task',
        },
      }],
    });
  }
}

async function seedUnmatchedConversation() {
  const { conversationLayout } = await import('../../../../src/main/util/project-layout');
  const { readJson, writeJson, appendJsonlAtomic } = await import('../../../../src/main/storage');
  const layout = conversationLayout(UID, 'gconv-new-rule', null);
  const now = '2026-11-12T00:00:00.000Z';
  const conversation = {
    ownerId: UID, conversation_id: 'gconv-new-rule', title: '新规则对话', kind: 'normal', agent_id: '', skill_id: '',
    session_id: 'gconv-gconv-new-rule', created_at: now, updated_at: now,
  };
  const existing = await readJson<unknown[]>(layout.indexFile);
  await writeJson(layout.indexFile, [...(Array.isArray(existing) ? existing : []), conversation]);
  await writeJson(layout.metaFile, conversation);
  await appendJsonlAtomic(layout.messageFile, {
    id: 'msg-new-rule', ts: now, from: 'user', to: ['commander'], text: '以后做报表都要加一列环比。',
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

/** 副本挂派生来源（基线 fromVersion），官方原件已装 toVersion 且正文新增一步。 */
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

async function seedEntityType() {
  const ontology = await import('../../../../src/main/features/cognition/ontology/service');
  await ontology.commitOntologyCommand(UID, {
    commandId: 'scan-person-type-create',
    expectedRevision: 3,
    actions: [{
      intent: 'create',
      recordId: 'def-person-scan',
      sourceLabel: 'synthetic scan fixture',
      record: {
        kind: 'definition', moduleId: 'mod-scan', name: '人员类型', description: '', definitionKind: 'type',
        subjectTypes: [], objectTypes: [], valueType: 'text', cardinality: 'one', cardinalityAnchor: 'subject',
        access: 'task',
      },
    }],
  });
}

async function seedAssertionTargets() {
  await seedEntityType();
  const ontology = await import('../../../../src/main/features/cognition/ontology/service');
  await ontology.commitOntologyCommand(UID, {
    commandId: 'scan-role-attribute',
    expectedRevision: 4,
    actions: [{
      intent: 'create', recordId: 'def-role-scan', sourceLabel: 'synthetic scan fixture',
      record: {
        kind: 'definition', moduleId: 'mod-scan', name: '职责', description: '', definitionKind: 'attribute',
        subjectTypes: ['def-person-scan'], objectTypes: [], valueType: 'text',
        cardinality: 'one', cardinalityAnchor: 'subject', access: 'task',
      },
    }],
  });
  await ontology.commitOntologyCommand(UID, {
    commandId: 'scan-person-entity',
    expectedRevision: 5,
    actions: [{
      intent: 'create', recordId: 'entity-person-scan', sourceLabel: 'synthetic scan fixture',
      record: {
        kind: 'entity', moduleId: 'mod-scan', typeId: 'def-person-scan', name: '李四',
        description: '', aliases: [], identityStatus: 'confirmed', access: 'task',
      },
    }],
  });
}

async function seedDuplicateSkill() {
  const { userSkillsDir } = await import('../../../../src/main/paths');
  const { writeJson } = await import('../../../../src/main/storage');
  const dir = path.join(userSkillsDir(UID), 'skill-scan-zzz-copy');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'SKILL.md'), '---\nname: 扫描验证技能\ndescription: synthetic\n---\n\n# body\n\n- 独有补充：先核对来源再交付。\n', 'utf8');
  await writeJson(path.join(dir, '_meta.json'), { cognition_owned: true, cognition_source: 'formed' });
}

describe('cognition scan single chain', () => {
  it('covers every in-use asset once and produces an archive proposal without writing', async () => {
    await seed();
    const ontology = await import('../../../../src/main/features/cognition/ontology/service');
    const beforeRevision = ontology.readOntologyDocument(UID).revision;
    const { runCognitionScan } = await import('../../../../src/main/features/cognition/scan/service');
    const receipt = await runCognitionScan(UID, 'manual', { now: new Date('2026-11-12T01:00:00.000Z') });

    expect(receipt.status).toBe('completed');
    expect(receipt.snapshot).toMatchObject({ ontologyRecords: 2, skills: 1, conversations: 1, assets: 3 });
    expect(receipt.counts).toMatchObject({ workOrders: 3, noChange: 2, proposals: 1, failed: 0 });

    const assetKeys = receipt.workOrders.filter(order => order.asset)
      .map(order => `${order.asset!.kind}:${order.asset!.id}`);
    expect(new Set(assetKeys).size).toBe(3);
    expect(assetKeys.sort()).toEqual(['ontology:rule-scan-0', 'ontology:rule-scan-1', 'skill:skill-scan-owned']);

    const duplicate = receipt.workOrders.find(order => order.asset?.id === 'rule-scan-1');
    expect(duplicate).toMatchObject({ conclusion: 'archive_delete', reason: 'duplicate_rule', proposalId: expect.stringMatching(/^csp-/) });
    expect(receipt.proposals).toHaveLength(1);
    expect(receipt.proposals[0]).toMatchObject({
      action: 'archive_delete', status: 'pending_review', target: { kind: 'ontology', id: 'rule-scan-1' },
    });
    expect(receipt.workOrders.find(order => order.asset?.id === 'rule-scan-0')?.evidence.conversationIds)
      .toContain('gconv-scan');
    expect(ontology.readOntologyDocument(UID).revision).toBe(beforeRevision);
  });

  it('reuses an open proposal and does not rescan already covered conversations', async () => {
    await seed();
    const { runCognitionScan, readCognitionScanStatus } = await import('../../../../src/main/features/cognition/scan/service');
    const first = await runCognitionScan(UID, 'manual', { now: new Date('2026-11-12T01:00:00.000Z') });
    expect(first.proposals).toHaveLength(1);

    const second = await runCognitionScan(UID, 'manual', { now: new Date('2026-11-12T02:00:00.000Z') });
    expect(second.status).toBe('completed');
    expect(second.snapshot.conversations).toBe(0);
    expect(second.counts.proposals).toBe(0);
    expect(second.workOrders.find(order => order.asset?.id === 'rule-scan-1')?.proposalId)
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

    // 会话只被触碰（如改标题）：updated_at 前移但没有任何新消息，不算新对话，
    // 不应进入扫描输入，更不应占用语义抽取预算。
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
    // 真实改名走 chats 写入口会失效列表缓存；直接改盘后同样失效，模拟同一路径。
    const { invalidateConversationCaches } = await import('../../../../src/main/features/chats');
    invalidateConversationCaches(UID);

    const second = await runCognitionScan(UID, 'manual', { now: new Date('2026-11-12T03:00:00.000Z') });
    expect(second.status).toBe('completed');
    expect(second.snapshot.conversations).toBe(0);
    expect(second.workOrders.filter(order => !order.asset)).toHaveLength(0);
  });

  it('applies an approved archive proposal through the ontology command layer', async () => {
    await seed();
    const { runCognitionScan } = await import('../../../../src/main/features/cognition/scan/service');
    const { listOpenCognitionScanProposals, resolveCognitionScanProposal } = await import('../../../../src/main/features/cognition/scan/proposals');
    const first = await runCognitionScan(UID, 'manual', { now: new Date('2026-11-12T01:00:00.000Z') });
    const open = await listOpenCognitionScanProposals(UID);
    expect(open).toHaveLength(1);
    expect(open[0].id).toBe(first.proposals[0].id);

    const applied = await resolveCognitionScanProposal(UID, open[0].id, 'approve');
    expect(applied).toMatchObject({ status: 'applied', resolution: { decision: 'approve', actor: 'user' } });
    expect(applied.resolution?.ontologyRevision).toBeGreaterThan(0);

    const ontology = await import('../../../../src/main/features/cognition/ontology/service');
    expect(ontology.readOntologyDocument(UID).records['rule-scan-1']?.status).toBe('archived');
    const { readCognitionScanStatus } = await import('../../../../src/main/features/cognition/scan/service');
    const statusAfter = await readCognitionScanStatus(UID);
    expect(statusAfter.lastRun?.proposals.find(p => p.id === open[0].id)?.status).toBe('applied');

    const after = await runCognitionScan(UID, 'manual', { now: new Date('2026-11-12T03:00:00.000Z') });
    expect(after.snapshot.assets).toBe(2);
    expect(after.counts.proposals).toBe(0);
    expect(after.workOrders.some(order => order.asset?.id === 'rule-scan-1')).toBe(false);
  });

  it('routes a scan inbox item through the one inbox decision channel', async () => {
    await seed();
    const { runCognitionScan } = await import('../../../../src/main/features/cognition/scan/service');
    const first = await runCognitionScan(UID, 'manual', { now: new Date('2026-11-12T01:00:00.000Z') });
    const { resolveCognitionInboxItem } = await import('../../../../src/main/features/cognition/inbox-adapter');
    const result = await resolveCognitionInboxItem(UID, { id: `scan:${first.proposals[0].id}`, action: 'approve' });
    expect(result).toMatchObject({ ok: true, target: 'cognition_scan_proposal', status: 'applied' });
  });

  it('proposes and applies an entity merge through the ontology command layer', async () => {
    await seed();
    await seedDuplicateEntities();
    const { runCognitionScan } = await import('../../../../src/main/features/cognition/scan/service');
    const { resolveCognitionScanProposal } = await import('../../../../src/main/features/cognition/scan/proposals');
    const receipt = await runCognitionScan(UID, 'manual', { now: new Date('2026-11-12T01:00:00.000Z') });
    const merge = receipt.proposals.find(proposal => proposal.action === 'merge');
    expect(merge).toMatchObject({
      target: { kind: 'ontology', id: 'entity-scan-b' },
      mergeInto: { kind: 'ontology', id: 'entity-scan-a' },
    });

    const applied = await resolveCognitionScanProposal(UID, merge!.id, 'approve');
    expect(applied.status).toBe('applied');
    const ontology = await import('../../../../src/main/features/cognition/ontology/service');
    const doc = ontology.readOntologyDocument(UID);
    expect(doc.records['entity-scan-b']?.status).toBe('archived');
    const surviving = doc.records['entity-scan-a'];
    expect(surviving?.kind).toBe('entity');
    if (surviving?.kind === 'entity') {
      expect(surviving.version).toBeGreaterThan(1);
      expect(surviving.aliases).not.toContain('entity-scan-b');
    }
  });

  it('lets the model propose an archive only from supplied evidence', async () => {
    await seed();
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
      && proposal.target?.id === 'rule-scan-0');
    expect(semantic).toMatchObject({ evidenceLabels: ['conversation:gconv-scan'], status: 'pending_review' });
  });

  it('rejects model evidence labels that were not supplied', async () => {
    await seed();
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
    expect(receipt.proposals.some(proposal => proposal.target?.id === 'rule-scan-0')).toBe(false);
    expect(receipt.workOrders.find(order => order.asset?.id === 'rule-scan-0')?.reason)
      .toBe('semantic_unknown_evidence');
  });

  it('applies a bounded semantic modify patch through the ontology command layer', async () => {
    await seed();
    const model = vi.fn(async () => JSON.stringify({
      decision: 'modify',
      reason: '对话证据要求补充截图。',
      evidence: ['conversation:gconv-scan'],
      patch: { requirement: '交付前必须包含验证段和截图。' },
    }));
    const { runCognitionScan } = await import('../../../../src/main/features/cognition/scan/service');
    const { resolveCognitionScanProposal } = await import('../../../../src/main/features/cognition/scan/proposals');
    const receipt = await runCognitionScan(UID, 'manual', {
      now: new Date('2026-11-12T01:00:00.000Z'),
      runModel: model,
      maxSemanticAssets: 2,
    });
    const proposal = receipt.proposals.find(row => row.action === 'modify' && row.target?.id === 'rule-scan-0');
    expect(proposal).toMatchObject({ patch: { requirement: '交付前必须包含验证段和截图。' } });
    const applied = await resolveCognitionScanProposal(UID, proposal!.id, 'approve');
    expect(applied.status).toBe('applied');
    const ontology = await import('../../../../src/main/features/cognition/ontology/service');
    const rule = ontology.readOntologyDocument(UID).records['rule-scan-0'];
    expect(rule?.kind).toBe('rule');
    if (rule?.kind === 'rule') expect(rule.requirement).toBe('交付前必须包含验证段和截图。');
  });

  it('normalizes a single-string condition into a list before saving the modify proposal', async () => {
    await seed();
    const model = vi.fn(async () => JSON.stringify({
      decision: 'modify',
      reason: '对话证据明确了适用范围。',
      evidence: ['conversation:gconv-scan'],
      patch: { applicableWhen: '  审计场景  ' },
    }));
    const { runCognitionScan } = await import('../../../../src/main/features/cognition/scan/service');
    const { resolveCognitionScanProposal } = await import('../../../../src/main/features/cognition/scan/proposals');
    const receipt = await runCognitionScan(UID, 'manual', {
      now: new Date('2026-11-12T01:00:00.000Z'),
      runModel: model,
      maxSemanticAssets: 2,
    });
    const proposal = receipt.proposals.find(row => row.action === 'modify' && row.target?.id === 'rule-scan-0');
    expect(proposal?.patch).toEqual({ applicableWhen: ['审计场景'] });
    const applied = await resolveCognitionScanProposal(UID, proposal!.id, 'approve');
    expect(applied.status).toBe('applied');
    const ontology = await import('../../../../src/main/features/cognition/ontology/service');
    const rule = ontology.readOntologyDocument(UID).records['rule-scan-0'];
    expect(rule?.kind).toBe('rule');
    if (rule?.kind === 'rule') expect(rule.applicableWhen).toEqual(['审计场景']);
  });

  it('refuses a modify proposal whose patch does not fit the target record', async () => {
    await seed();
    const model = vi.fn(async () => JSON.stringify({
      decision: 'modify',
      reason: '范围字段格式无效。',
      evidence: ['conversation:gconv-scan'],
      patch: { applicableWhen: 42 },
    }));
    const { runCognitionScan } = await import('../../../../src/main/features/cognition/scan/service');
    const receipt = await runCognitionScan(UID, 'manual', {
      now: new Date('2026-11-12T01:00:00.000Z'),
      runModel: model,
      maxSemanticAssets: 2,
    });
    expect(receipt.proposals.some(row => row.action === 'modify' && row.target?.id === 'rule-scan-0')).toBe(false);
    expect(receipt.workOrders.find(order => order.asset?.id === 'rule-scan-0')?.reason).toBe('semantic_patch_invalid');
  });

  it('normalizes a stored string patch at approval instead of failing', async () => {
    await seed();
    const model = vi.fn(async () => JSON.stringify({
      decision: 'modify',
      reason: '补充适用范围。',
      evidence: ['conversation:gconv-scan'],
      patch: { applicableWhen: '审计场景' },
    }));
    const { runCognitionScan } = await import('../../../../src/main/features/cognition/scan/service');
    const { resolveCognitionScanProposal } = await import('../../../../src/main/features/cognition/scan/proposals');
    const { readCognitionScanProposal, writeCognitionScanProposal } = await import('../../../../src/main/features/cognition/scan/store');
    const receipt = await runCognitionScan(UID, 'manual', {
      now: new Date('2026-11-12T01:00:00.000Z'),
      runModel: model,
      maxSemanticAssets: 2,
    });
    const proposal = receipt.proposals.find(row => row.action === 'modify' && row.target?.id === 'rule-scan-0')!;
    const stored = await readCognitionScanProposal(UID, proposal.id);
    await writeCognitionScanProposal(UID, { ...stored!, patch: { applicableWhen: '审计场景' } });
    const applied = await resolveCognitionScanProposal(UID, proposal.id, 'approve');
    expect(applied.status).toBe('applied');
    expect(applied.patch).toEqual({ applicableWhen: ['审计场景'] });
    const ontology = await import('../../../../src/main/features/cognition/ontology/service');
    const rule = ontology.readOntologyDocument(UID).records['rule-scan-0'];
    expect(rule?.kind).toBe('rule');
    if (rule?.kind === 'rule') expect(rule.applicableWhen).toEqual(['审计场景']);
  });

  it('rejects approving a stored patch that cannot fit the record', async () => {
    await seed();
    const model = vi.fn(async () => JSON.stringify({
      decision: 'modify',
      reason: '补充适用范围。',
      evidence: ['conversation:gconv-scan'],
      patch: { applicableWhen: '审计场景' },
    }));
    const { runCognitionScan } = await import('../../../../src/main/features/cognition/scan/service');
    const { resolveCognitionScanProposal } = await import('../../../../src/main/features/cognition/scan/proposals');
    const { readCognitionScanProposal, writeCognitionScanProposal } = await import('../../../../src/main/features/cognition/scan/store');
    const receipt = await runCognitionScan(UID, 'manual', {
      now: new Date('2026-11-12T01:00:00.000Z'),
      runModel: model,
      maxSemanticAssets: 2,
    });
    const proposal = receipt.proposals.find(row => row.action === 'modify' && row.target?.id === 'rule-scan-0')!;
    const stored = await readCognitionScanProposal(UID, proposal.id);
    await writeCognitionScanProposal(UID, { ...stored!, patch: { applicableWhen: 42 } });
    await expect(resolveCognitionScanProposal(UID, proposal.id, 'approve')).rejects.toMatchObject({ code: 'invalid_patch' });
    const after = await readCognitionScanProposal(UID, proposal.id);
    expect(after?.status).toBe('pending_review');
    const ontology = await import('../../../../src/main/features/cognition/ontology/service');
    expect(ontology.readOntologyDocument(UID).records['rule-scan-0']?.version).toBe(1);
  });

  it('supersedes a stale pending modify proposal on the next scan', async () => {
    await seed();
    const model = vi.fn(async () => JSON.stringify({
      decision: 'modify',
      reason: '补充适用范围。',
      evidence: ['conversation:gconv-scan'],
      patch: { applicableWhen: '审计场景' },
    }));
    const { runCognitionScan } = await import('../../../../src/main/features/cognition/scan/service');
    const { resolveCognitionScanProposal } = await import('../../../../src/main/features/cognition/scan/proposals');
    const { readCognitionScanProposal, writeCognitionScanProposal } = await import('../../../../src/main/features/cognition/scan/store');
    const first = await runCognitionScan(UID, 'manual', {
      now: new Date('2026-11-12T01:00:00.000Z'),
      runModel: model,
      maxSemanticAssets: 2,
    });
    const proposal = first.proposals.find(row => row.action === 'modify' && row.target?.id === 'rule-scan-0')!;
    const stored = await readCognitionScanProposal(UID, proposal.id);
    await writeCognitionScanProposal(UID, { ...stored!, patch: { applicableWhen: 42 } });
    const second = await runCognitionScan(UID, 'manual', {
      now: new Date('2026-11-12T03:00:00.000Z'),
      runModel: model,
      maxSemanticAssets: 2,
    });
    const refreshed = await readCognitionScanProposal(UID, proposal.id);
    expect(refreshed).toMatchObject({ status: 'superseded', patch: { applicableWhen: 42 } });
    expect(second.proposals.some(row => row.id === proposal.id)).toBe(false);
    await expect(resolveCognitionScanProposal(UID, proposal.id, 'approve')).rejects.toMatchObject({ code: 'proposal_not_pending' });
    const ontology = await import('../../../../src/main/features/cognition/ontology/service');
    expect(ontology.readOntologyDocument(UID).records['rule-scan-0']?.version).toBe(1);
  });

  it('extracts a new rule from an unmatched conversation and creates it after approval', async () => {
    await seed();
    await seedUnmatchedConversation();
    const model = vi.fn(async () => JSON.stringify({
      decision: 'create',
      reason: '用户明确提出以后做报表都要加环比。',
      evidence: ['conversation:gconv-new-rule'],
      rule: {
        moduleId: 'mod-scan', name: '报表环比',
        requirement: '做报表时都要加一列环比。', strength: 'default', exception: '',
      },
    }));
    const { runCognitionScan } = await import('../../../../src/main/features/cognition/scan/service');
    const { resolveCognitionScanProposal } = await import('../../../../src/main/features/cognition/scan/proposals');
    const receipt = await runCognitionScan(UID, 'manual', {
      now: new Date('2026-11-12T01:00:00.000Z'),
      runModel: model,
      maxSemanticAssets: 0,
      maxSemanticCreates: 2,
    });
    const create = receipt.proposals.find(proposal => proposal.action === 'create');
    expect(create).toMatchObject({
      createRecord: { kind: 'rule', moduleId: 'mod-scan', requirement: '做报表时都要加一列环比。' },
      evidenceLabels: ['conversation:gconv-new-rule'],
    });
    const applied = await resolveCognitionScanProposal(UID, create!.id, 'approve');
    expect(applied.status).toBe('applied');
    const ontology = await import('../../../../src/main/features/cognition/ontology/service');
    const created = Object.values(ontology.readOntologyDocument(UID).records)
      .find(record => record.kind === 'rule' && record.requirement === '做报表时都要加一列环比。');
    expect(created?.kind).toBe('rule');
  });

  it('repairs an invalid evidence label once instead of dropping the judgment', async () => {
    await seed();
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
    expect(receipt.proposals.find(proposal => proposal.target?.id === 'rule-scan-0')?.summary)
      .toContain('第二次改用本单证据');
  });

  it('extracts a JSON object even when the model adds prose', async () => {
    await seed();
    const model = vi.fn(async () => '结论如下：\n```json\n{"decision":"no_change","reason":"证据不足，保持现状。"}\n```\n完成。');
    const { runCognitionScan } = await import('../../../../src/main/features/cognition/scan/service');
    const receipt = await runCognitionScan(UID, 'manual', {
      now: new Date('2026-11-12T01:00:00.000Z'),
      runModel: model,
      maxSemanticAssets: 2,
    });
    expect(model).toHaveBeenCalledTimes(1);
    expect(receipt.workOrders.find(order => order.asset?.id === 'rule-scan-0')?.reason)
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

  it('supersedes a pending proposal when the target version changed', async () => {
    await seed();
    const model = vi.fn(async () => JSON.stringify({
      decision: 'modify',
      reason: '对话证据要求补充例外。',
      evidence: ['conversation:gconv-scan'],
      patch: { exception: '人工确认的例外。' },
    }));
    const { runCognitionScan } = await import('../../../../src/main/features/cognition/scan/service');
    const first = await runCognitionScan(UID, 'manual', {
      now: new Date('2026-11-12T01:00:00.000Z'),
      runModel: model,
      maxSemanticAssets: 2,
    });
    const pending = first.proposals.find(proposal => proposal.action === 'modify' && proposal.target?.id === 'rule-scan-0')!;
    const ontology = await import('../../../../src/main/features/cognition/ontology/service');
    const document = ontology.readOntologyDocument(UID);
    const rule = document.records['rule-scan-0'];
    expect(rule?.kind).toBe('rule');
    await ontology.commitOntologyCommand(UID, {
      commandId: 'manual-rule-version-bump',
      expectedRevision: document.revision,
      actions: [{
        intent: 'update', recordId: 'rule-scan-0',
        expectedVersion: rule!.kind === 'rule' ? rule!.version : 1,
        patch: { exception: '人工确认的例外。' },
        sourceLabel: 'manual test change',
      }],
    });

    const second = await runCognitionScan(UID, 'manual', { now: new Date('2026-11-12T02:00:00.000Z') });
    const { readCognitionScanProposal } = await import('../../../../src/main/features/cognition/scan/store');
    expect((await readCognitionScanProposal(UID, pending.id))?.status).toBe('superseded');
    expect(second.workOrders.find(order => order.asset?.id === 'rule-scan-0')?.reason)
      .toBe('proposal_superseded');
  });

  it('extracts a new entity from an unmatched conversation and creates it unresolved', async () => {
    await seed();
    await seedEntityType();
    await seedUnmatchedConversation();
    const model = vi.fn(async () => JSON.stringify({
      decision: 'create',
      reason: '用户明确提到项目负责人张三。',
      evidence: ['conversation:gconv-new-rule'],
      item: {
        kind: 'entity', moduleId: 'mod-scan', typeId: 'def-person-scan',
        name: '张三', description: '项目负责人', aliases: ['张工'],
      },
    }));
    const { runCognitionScan } = await import('../../../../src/main/features/cognition/scan/service');
    const { resolveCognitionScanProposal } = await import('../../../../src/main/features/cognition/scan/proposals');
    const receipt = await runCognitionScan(UID, 'manual', {
      now: new Date('2026-11-12T01:00:00.000Z'),
      runModel: model,
      maxSemanticAssets: 0,
      maxSemanticCreates: 2,
    });
    const create = receipt.proposals.find(proposal => proposal.action === 'create'
      && proposal.createRecord?.kind === 'entity');
    expect(create).toMatchObject({
      createRecord: { kind: 'entity', moduleId: 'mod-scan', typeId: 'def-person-scan', identityStatus: 'unresolved' },
    });
    const applied = await resolveCognitionScanProposal(UID, create!.id, 'approve');
    expect(applied.status).toBe('applied');
    const ontology = await import('../../../../src/main/features/cognition/ontology/service');
    const entity = Object.values(ontology.readOntologyDocument(UID).records)
      .find(record => record.kind === 'entity' && record.name === '张三');
    expect(entity?.kind).toBe('entity');
    if (entity?.kind === 'entity') expect(entity.identityStatus).toBe('unresolved');
  });

  it('extracts a text assertion from an unmatched conversation and creates it inferred', async () => {
    await seed();
    await seedAssertionTargets();
    await seedUnmatchedConversation();
    const model = vi.fn(async () => JSON.stringify({
      decision: 'create',
      reason: '用户说明了李四的职责。',
      evidence: ['conversation:gconv-new-rule'],
      item: {
        kind: 'assertion', moduleId: 'mod-scan', name: '李四职责',
        subjectId: 'entity-person-scan', definitionId: 'def-role-scan', value: '负责报表核对',
      },
    }));
    const { runCognitionScan } = await import('../../../../src/main/features/cognition/scan/service');
    const { resolveCognitionScanProposal } = await import('../../../../src/main/features/cognition/scan/proposals');
    const receipt = await runCognitionScan(UID, 'manual', {
      now: new Date('2026-11-12T01:00:00.000Z'),
      runModel: model,
      maxSemanticAssets: 0,
      maxSemanticCreates: 2,
    });
    const create = receipt.proposals.find(proposal => proposal.action === 'create'
      && proposal.createRecord?.kind === 'assertion');
    expect(create).toMatchObject({
      createRecord: {
        kind: 'assertion', subjectId: 'entity-person-scan', definitionId: 'def-role-scan',
        object: { kind: 'literal', valueType: 'text', value: '负责报表核对' }, certainty: 'inferred',
      },
    });
    const applied = await resolveCognitionScanProposal(UID, create!.id, 'approve');
    expect(applied.status).toBe('applied');
    const ontology = await import('../../../../src/main/features/cognition/ontology/service');
    const assertion = Object.values(ontology.readOntologyDocument(UID).records)
      .find(record => record.kind === 'assertion' && record.subjectId === 'entity-person-scan');
    expect(assertion?.kind).toBe('assertion');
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
      String(systemPrompt).includes('extract at most one reusable knowledge item')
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

  it('returns a held receipt when background learning is off', async () => {
    await seed();
    const settings = await import('../../../../src/main/features/recall/capture-settings');
    await settings.updateRecallCaptureSettings(UID, { enabled: false });
    const { runCognitionScan } = await import('../../../../src/main/features/cognition/scan/service');
    const receipt = await runCognitionScan(UID, 'manual', { now: new Date('2026-11-12T01:00:00.000Z') });
    expect(receipt.status).toBe('held');
    expect(receipt.reason).toBe('background_learning_disabled');
    expect(receipt.workOrders).toHaveLength(0);
  });
});
