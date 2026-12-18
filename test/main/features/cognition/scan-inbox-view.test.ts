import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

vi.mock('../../../../src/main/logger', () => ({
  createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));

const UID = 'user-scan-inbox-view';
let root: string;
let previous: string | undefined;

beforeEach(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'cogseed-scan-inbox-view-'));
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

async function seedMdAssets() {
  const { createOntologyMd, mutateOntologyMd } = await import('../../../../src/main/features/cognition/ontology-md/store');
  await createOntologyMd(UID, {
    id: 'personal',
    title: '扫描验证',
    scope: 'personal',
    access: 'task',
  });
  await mutateOntologyMd(UID, 'personal', {
    kind: 'upsertRule',
    title: '公开演示PPT须有高设计感',
    body: '必须有插画和背景。',
  });
  await mutateOntologyMd(UID, 'personal', {
    kind: 'upsertEntity',
    name: '项目模板',
    entityType: '文档',
    summary: '旧模板说明',
  });
  const doc = await mutateOntologyMd(UID, 'personal', {
    kind: 'upsertConcept',
    name: '对齐基线',
    description: '旧概念定义',
    boundary: '旧边界',
  });
  const rule = doc.parsed.rules.find((r) => r.title === '公开演示PPT须有高设计感')!;
  const entity = doc.parsed.entities.find((e) => e.name === '项目模板')!;
  const concept = doc.parsed.concepts.find((c) => c.name === '对齐基线')!;
  return {
    version: doc.parsed.meta.version,
    ruleAnchorId: rule.anchorId!,
    ruleRefId: `md-rule:personal:${rule.anchorId}`,
    entityRefId: `md-entity:personal:${entity.anchorId}`,
    conceptRefId: `md-concept:personal:${concept.anchorId}`,
  };
}

function proposal(extra: Record<string, unknown> = {}) {
  return {
    id: 'csp-view',
    workOrderId: 'wo-view',
    action: 'modify',
    target: { kind: 'ontology', id: 'md-rule:personal:公开演示PPT须有高设计感', title: '公开演示PPT须有高设计感', moduleId: 'personal', version: 4 },
    targetVersion: 4,
    summary: 'The template gap review finds a missing overlap rule.',
    evidence: { conversationIds: [], reviewIds: [], usageReceiptIds: [], structuralIssueKeys: [] },
    evidenceLabels: ['review:ksr-a', 'review:ksr-b', 'conversation:gconv-a'],
    status: 'pending_review',
    createdAt: '2026-11-25T02:03:00.000Z',
    ...extra,
  } as any;
}

describe('scan proposal inbox view', () => {
  it('描出 ONTOLOGY.md 规则修改的真实前后值、模块与依据计数', async () => {
    const seeded = await seedMdAssets();
    const { describeScanProposal } = await import('../../../../src/main/features/cognition/scan/inbox-view');
    const view = describeScanProposal(UID, proposal({
      target: { kind: 'ontology', id: seeded.ruleRefId, title: '公开演示PPT须有高设计感', moduleId: 'personal', version: seeded.version },
      targetVersion: seeded.version,
      ontologyMdPatch: {
        ontologyId: 'personal',
        expectedVersion: seeded.version,
        mutation: {
          kind: 'upsertRule',
          title: '公开演示PPT须有高设计感',
          body: '必须有插画和背景；文字不得与卡片、分隔线重叠。',
        },
      },
    }));
    expect(view).toMatchObject({
      action: 'modify',
      targetKind: 'ontology',
      targetRecordKind: 'rule',
      targetTitle: '公开演示PPT须有高设计感',
      targetVersion: seeded.version,
      assetId: seeded.ruleRefId,
      moduleTitle: '扫描验证',
    });
    expect(view.changes).toEqual([{
      key: 'requirement',
      before: '必须有插画和背景。',
      after: '必须有插画和背景；文字不得与卡片、分隔线重叠。',
    }]);
    expect(view.evidence).toEqual({ reviews: 2, conversations: 1, structural: 0 });
    expect(view.createFields).toEqual([]);
  });

  it('技能补丁给出 find 与 replace 两段原文', async () => {
    const { describeScanProposal } = await import('../../../../src/main/features/cognition/scan/inbox-view');
    const view = describeScanProposal(UID, proposal({
      target: { kind: 'skill', id: 'ppt-visual-design', title: 'PPT视觉设计' },
      targetVersion: undefined,
      skillPatch: { file: 'SKILL.md', find: '交付前记录几何检查。', replace: '交付前记录几何、对比与重叠检查。' },
    }));
    expect(view.targetRecordKind).toBe('skill');
    expect(view.assetId).toBe('skill-ppt-visual-design');
    expect(view.changes).toEqual([{
      key: 'body', before: '交付前记录几何检查。', after: '交付前记录几何、对比与重叠检查。',
    }]);
  });

  it('新增 ONTOLOGY.md 规则给出完整字段与可读标题', async () => {
    const seeded = await seedMdAssets();
    const { describeScanProposal } = await import('../../../../src/main/features/cognition/scan/inbox-view');
    const view = describeScanProposal(UID, proposal({
      action: 'create',
      target: { kind: 'ontology', id: 'md-rule:personal:KSTAR 启用范围', title: 'KSTAR 启用范围', moduleId: 'personal', version: seeded.version },
      targetVersion: seeded.version,
      ontologyMdPatch: {
        ontologyId: 'personal',
        expectedVersion: seeded.version,
        mutation: {
          kind: 'upsertRule',
          title: 'KSTAR 启用范围',
          condition: '处理重复出现的任务时',
          body: '仅对会重复出现的任务开启 KSTAR。',
          exception: '一次性问答不开启',
        },
      },
    }));
    expect(view.targetTitle).toBe('KSTAR 启用范围');
    expect(view.targetRecordKind).toBe('rule');
    expect(view.moduleTitle).toBe('扫描验证');
    expect(view.createFields).toEqual([
      { key: 'name', value: 'KSTAR 启用范围' },
      { key: 'module', value: '扫描验证' },
      { key: 'condition', value: '处理重复出现的任务时' },
      { key: 'requirement', value: '仅对会重复出现的任务开启 KSTAR。' },
      { key: 'exception', value: '一次性问答不开启' },
    ]);
  });

  it('支持 deleteRule、fallback md-rule archive_delete、upsertEntity 与 upsertConcept 视图', async () => {
    const seeded = await seedMdAssets();
    const { describeScanProposal } = await import('../../../../src/main/features/cognition/scan/inbox-view');

    const delPatchView = describeScanProposal(UID, proposal({
      action: 'archive_delete',
      target: { kind: 'ontology', id: seeded.ruleRefId, title: '公开演示PPT须有高设计感', moduleId: 'personal', version: seeded.version },
      ontologyMdPatch: {
        ontologyId: 'personal',
        expectedVersion: seeded.version,
        mutation: { kind: 'deleteRule', ruleTitle: seeded.ruleAnchorId },
      },
    }));
    expect(delPatchView.targetTitle).toBe('公开演示PPT须有高设计感');
    expect(delPatchView.changes).toEqual([{ key: 'requirement', before: '必须有插画和背景。', after: '' }]);

    const delFallbackView = describeScanProposal(UID, proposal({
      action: 'archive_delete',
      target: { kind: 'ontology', id: seeded.ruleRefId, title: '公开演示PPT须有高设计感', moduleId: 'personal', version: seeded.version },
      targetVersion: seeded.version,
    }));
    expect(delFallbackView.targetKind).toBe('ontology');
    expect(delFallbackView.targetRecordKind).toBe('rule');
    expect(delFallbackView.changes).toEqual([{ key: 'requirement', before: '必须有插画和背景。', after: '' }]);

    const entityView = describeScanProposal(UID, proposal({
      target: { kind: 'ontology', id: seeded.entityRefId, title: '项目模板', moduleId: 'personal', version: seeded.version },
      ontologyMdPatch: {
        ontologyId: 'personal',
        expectedVersion: seeded.version,
        mutation: { kind: 'upsertEntity', name: '项目模板', summary: '新模板说明' },
      },
    }));
    expect(entityView.targetRecordKind).toBe('entity');
    expect(entityView.changes).toEqual([{ key: 'description', before: '旧模板说明', after: '新模板说明' }]);

    const conceptView = describeScanProposal(UID, proposal({
      target: { kind: 'ontology', id: seeded.conceptRefId, title: '对齐基线', moduleId: 'personal', version: seeded.version },
      ontologyMdPatch: {
        ontologyId: 'personal',
        expectedVersion: seeded.version,
        mutation: { kind: 'upsertConcept', name: '对齐基线', description: '新概念定义' },
      },
    }));
    expect(conceptView.targetRecordKind).toBe('definition');
    expect(conceptView.changes).toEqual([{ key: 'description', before: '旧概念定义', after: '新概念定义' }]);
  });

  it('被引用的复盘与对话带出可读摘要', async () => {
    const seeded = await seedMdAssets();
    const { describeScanProposal } = await import('../../../../src/main/features/cognition/scan/inbox-view');
    const view = describeScanProposal(UID, proposal({
      target: { kind: 'ontology', id: seeded.ruleRefId, title: '公开演示PPT须有高设计感', moduleId: 'personal', version: seeded.version },
      ontologyMdPatch: {
        ontologyId: 'personal',
        expectedVersion: seeded.version,
        mutation: { kind: 'upsertRule', title: '公开演示PPT须有高设计感', body: '必须有插画和背景；文字不得与卡片、分隔线重叠。' },
      },
      evidenceDetails: [
        { kind: 'review', id: 'ksr-a', outcome: 'met_expected', attribution: 'template_gap', confidence: 0.7, text: '几何检查抓不到文字压容器。' },
        { kind: 'conversation', id: 'gconv-a', title: 'KSTAR 链路', turns: 2, text: '怎么发挥 KSTAR 的能力？' },
        { kind: 'usage', id: 'ontuse-a', text: '' },
      ],
    }));
    expect(view.evidenceItems).toEqual([
      { kind: 'review', outcome: 'met_expected', attribution: 'template_gap', confidence: 0.7, title: '', turns: null, text: '几何检查抓不到文字压容器。' },
      { kind: 'conversation', outcome: '', attribution: '', confidence: null, title: 'KSTAR 链路', turns: 2, text: '怎么发挥 KSTAR 的能力？' },
    ]);
  });

  it('技能移出认知按真实后果描述，不带前后改动，且无法识别的残留提案安全降级不抛异常', async () => {
    const { describeScanProposal } = await import('../../../../src/main/features/cognition/scan/inbox-view');
    const view = describeScanProposal(UID, proposal({
      action: 'archive_delete',
      target: { kind: 'skill', id: 'rmb-uppercase', title: 'RMB 大写', version: 2 },
      targetVersion: 2,
    }));
    expect(view.targetRecordKind).toBe('skill');
    expect(view.changes).toEqual([]);
    expect(view.createFields).toEqual([]);

    const skillCreateView = describeScanProposal(UID, proposal({
      action: 'create',
      target: null,
      targetVersion: undefined,
      createRecord: { kind: 'skill', skillId: 'demo-skill', name: '演示技能', description: '简述', body: '步骤正文' },
    }));
    expect(skillCreateView.targetRecordKind).toBe('skill');
    expect(skillCreateView.createFields).toEqual([
      { key: 'name', value: '演示技能' },
      { key: 'description', value: '简述' },
      { key: 'body', value: '步骤正文' },
    ]);

    const degraded = describeScanProposal(UID, proposal({
      action: 'create',
      target: null,
      targetVersion: undefined,
      createRecord: { kind: 'assertion', moduleId: 'legacy-mod', name: '旧断言' },
    }));
    expect(degraded.changes).toEqual([]);
    expect(degraded.createFields).toEqual([]);
    expect(degraded.targetTitle).toBe('旧断言');
  });
});
