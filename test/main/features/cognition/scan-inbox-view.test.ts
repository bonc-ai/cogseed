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

async function seedRule() {
  const ontology = await import('../../../../src/main/features/cognition/ontology/service');
  await ontology.commitOntologyCommand(UID, {
    commandId: 'view-module', expectedRevision: 0,
    actions: [{
      intent: 'create', recordId: 'mod-view', sourceLabel: 'scan inbox view fixture',
      record: { kind: 'module', name: '扫描验证', description: 'synthetic', scope: { kind: 'personal' }, access: 'task' },
    }],
  });
  await ontology.commitOntologyCommand(UID, {
    commandId: 'view-rule', expectedRevision: 1,
    actions: [{
      intent: 'create', recordId: 'rule-view', sourceLabel: 'scan inbox view fixture',
      record: {
        kind: 'rule', moduleId: 'mod-view', name: '公开演示PPT须有高设计感',
        requirement: '必须有插画和背景。', strength: 'suggestion', condition: null,
        effect: { kind: 'note' }, exception: '', applicableWhen: [], forbiddenWhen: [],
      },
    }],
  });
}

function proposal(extra: Record<string, unknown> = {}) {
  return {
    id: 'csp-view', workOrderId: 'wo-view', action: 'modify',
    target: { kind: 'ontology', id: 'rule-view', title: '公开演示PPT须有高设计感', version: 1 },
    targetVersion: 1, summary: 'The template gap review finds a missing overlap rule.',
    evidence: {}, evidenceLabels: ['review:ksr-a', 'review:ksr-b', 'conversation:gconv-a'],
    status: 'pending_review', createdAt: '2026-11-25T02:03:00.000Z',
    ...extra,
  } as any;
}

describe('scan proposal inbox view', () => {
  it('描出本体修改的真实前后值、模块与依据计数', async () => {
    await seedRule();
    const { describeScanProposal } = await import('../../../../src/main/features/cognition/scan/inbox-view');
    const view = describeScanProposal(UID, proposal({
      patch: { requirement: '必须有插画和背景；文字不得与卡片、分隔线重叠。' },
    }));
    expect(view).toMatchObject({
      action: 'modify', targetKind: 'ontology', targetRecordKind: 'rule',
      targetTitle: '公开演示PPT须有高设计感', targetVersion: 1, assetId: 'rule-view', moduleTitle: '扫描验证',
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

  it('新增规则给出完整字段与可读标题', async () => {
    await seedRule();
    const { describeScanProposal } = await import('../../../../src/main/features/cognition/scan/inbox-view');
    const view = describeScanProposal(UID, proposal({
      action: 'create', target: null, targetVersion: undefined,
      createRecord: {
        kind: 'rule', moduleId: 'mod-view', name: 'KSTAR 启用范围',
        requirement: '仅对会重复出现的任务开启 KSTAR。', strength: 'suggestion',
        condition: null, effect: { kind: 'note' }, exception: '一次性问答不开启', access: 'task',
      },
    }));
    expect(view.targetTitle).toBe('KSTAR 启用范围');
    expect(view.targetRecordKind).toBe('rule');
    expect(view.moduleTitle).toBe('扫描验证');
    expect(view.createFields).toEqual([
      { key: 'name', value: 'KSTAR 启用范围' },
      { key: 'module', value: '扫描验证' },
      { key: 'requirement', value: '仅对会重复出现的任务开启 KSTAR。' },
      { key: 'exception', value: '一次性问答不开启' },
      { key: 'strength', value: 'suggestion' },
      { key: 'access', value: 'task' },
    ]);
  });

  it('被引用的复盘与对话带出可读摘要', async () => {
    await seedRule();
    const { describeScanProposal } = await import('../../../../src/main/features/cognition/scan/inbox-view');
    const view = describeScanProposal(UID, proposal({
      patch: { requirement: '必须有插画和背景；文字不得与卡片、分隔线重叠。' },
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

  it('技能移出认知按真实后果描述，不带前后改动', async () => {
    const { describeScanProposal } = await import('../../../../src/main/features/cognition/scan/inbox-view');
    const view = describeScanProposal(UID, proposal({
      action: 'archive_delete',
      target: { kind: 'skill', id: 'rmb-uppercase', title: 'RMB 大写', version: 2 },
      targetVersion: 2, patch: undefined,
    }));
    expect(view.targetRecordKind).toBe('skill');
    expect(view.changes).toEqual([]);
    expect(view.createFields).toEqual([]);
  });
});
