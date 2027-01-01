/** Read-only task slot resolution, three-axis checked receipts, and legacy filled receipt compatibility.
 * All identities, projects and facts below are synthetic fixtures. */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

vi.mock('../../../../src/main/features/cognition/store-events', () => ({ notifyCognitionWrite: vi.fn() }));
vi.mock('../../../../src/main/logger', () => ({ createLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }) }));

const userId = 'slots-user';
let root: string, previousRoot: string | undefined;
beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'cogseed-slots-')); previousRoot = process.env.COGSEED_WORKSPACE_ROOT; process.env.COGSEED_WORKSPACE_ROOT = root; vi.resetModules(); });
afterEach(() => { vi.restoreAllMocks(); if (previousRoot === undefined) delete process.env.COGSEED_WORKSPACE_ROOT; else process.env.COGSEED_WORKSPACE_ROOT = previousRoot; fs.rmSync(root, { recursive: true, force: true }); });

async function seedOntology() {
  const { createOntologyMd, mutateOntologyMd } = await import('../../../../src/main/features/cognition/ontology-md/store');
  await createOntologyMd(userId, { id: 'project-module', title: '项目协作', scope: 'project', scopeId: 'project-a', access: 'task' });
  await mutateOntologyMd(userId, 'project-module', {
    kind: 'upsertEntity',
    name: '项目甲',
    entityType: '项目',
    relations: [{ predicate: '接收周报', target: '王芳', targetKind: 'entity', status: '当前', sources: [] }],
    facts: [],
  });
  await mutateOntologyMd(userId, 'project-module', {
    kind: 'upsertEntity',
    name: '王芳',
    entityType: '人物',
    summary: '研发部',
  });
  await mutateOntologyMd(userId, 'project-module', {
    kind: 'upsertEntity',
    name: '李明',
    entityType: '人物',
    summary: '研发部',
  });
  await mutateOntologyMd(userId, 'project-module', {
    kind: 'upsertRule',
    title: '周报包含进展和风险',
    body: '周报应包含本周进展及风险',
  });
  await createOntologyMd(userId, { id: 'project-dup-module', title: '协作补充', scope: 'project', scopeId: 'project-a', access: 'task' });
  await mutateOntologyMd(userId, 'project-dup-module', {
    kind: 'upsertEntity',
    name: '李明',
    entityType: '人物',
    summary: '销售部',
  });
}

const projectContext = { projectId: 'project-a' };

describe('resolveOntologySlots（本体轴只读解析）', () => {
  it('fact 槽位绑定当前事实，带 moduleId/recordId/version；规则槽位绑定适用规则', async () => {
    await seedOntology();
    const { resolveOntologySlots } = await import('../../../../src/main/features/cognition_kernel');
    const result = await resolveOntologySlots(userId, [
      { slot: '周报-固定接收人', kind: 'fact', relation: '接收周报', subjectRequired: true },
      { slot: '周报-适用要求', kind: 'rule', ruleKeyword: '周报', required: false },
    ], { context: projectContext, subjects: { '周报-固定接收人': '项目甲' } });
    expect(result.missing).toEqual([]);
    const fact = result.bound.find(hit => hit.kind === 'fact');
    expect(fact).toMatchObject({
      slot: '周报-固定接收人',
      moduleId: 'project-module',
      recordId: expect.stringMatching(/^md-entity:project-module:/),
      truth: 'true',
    });
    expect(fact?.version).toBeGreaterThanOrEqual(2);
    expect(fact?.statement).toContain('王芳');
    const rule = result.bound.find(hit => hit.kind === 'rule');
    expect(rule).toMatchObject({ recordId: expect.stringMatching(/^md-rule:project-module:/) });
  });

  it('主体未绑定／找不到主体→no_value；同名两个李明→拒绝并列说明；范围外→not_authorized', async () => {
    await seedOntology();
    const { resolveOntologySlots } = await import('../../../../src/main/features/cognition_kernel');
    const noSubject = await resolveOntologySlots(userId, [{ slot: '周报-固定接收人', kind: 'fact', relation: '接收周报', subjectRequired: true }], { context: projectContext });
    expect(noSubject.missing[0]).toMatchObject({ slot: '周报-固定接收人', reason: 'no_value' });
    expect(noSubject.missing[0].note).toContain('主体');

    const notFound = await resolveOntologySlots(userId, [{ slot: 's', kind: 'fact', relation: '接收周报', subjectRequired: true }], { context: projectContext, subjects: { s: '项目乙' } });
    expect(notFound.missing[0]?.note).toContain('项目乙');

    const ambiguous = await resolveOntologySlots(userId, [{ slot: 's', kind: 'fact', relation: '接收周报', subjectRequired: true }], { context: projectContext, subjects: { s: '李明' } });
    expect(ambiguous.bound).toEqual([]);
    expect(ambiguous.missing[0]?.note).toContain('同名对象有 2 个');

    const outOfScope = await resolveOntologySlots(userId, [{ slot: 's', kind: 'fact', relation: '接收周报', subjectRequired: true }], { context: { projectId: 'project-other' }, subjects: { s: '项目甲' } });
    expect(outOfScope.missing[0]).toMatchObject({ reason: 'not_authorized' });
    expect(outOfScope.bound).toEqual([]);
  });

  it('规则槽位找不到规则不算缺（没有规则不是缺口）', async () => {
    await seedOntology();
    const { resolveOntologySlots } = await import('../../../../src/main/features/cognition_kernel');
    const result = await resolveOntologySlots(userId, [{ slot: '合成任务-规则', kind: 'rule', ruleKeyword: '合成任务' }], { context: projectContext });
    expect(result.bound).toEqual([]);
    expect(result.missing).toEqual([]);
  });
});

async function seedWeeklyTemplateSkill() {
  const { userSkillsDir } = await import('../../../../src/main/paths');
  const { writeJson } = await import('../../../../src/main/storage');
  const skillDir = path.join(userSkillsDir(userId), 'weekly-template');
  fs.mkdirSync(skillDir, { recursive: true });
  fs.writeFileSync(
    path.join(skillDir, 'SKILL.md'),
    '---\nname: 周报模板\ndescription: 周报模板\nversion: 3\n---\n\n进展/风险/下周计划\n',
    'utf8',
  );
  await writeJson(path.join(skillDir, '_meta.json'), { cognition_owned: true, cognition_source: 'manual' });
}

describe('resolveAssetSlots（方法资产轴只读解析）', () => {
  it('按类型+标题绑定资产；没有该资产如实 no_value', async () => {
    await seedOntology();
    await seedWeeklyTemplateSkill();
    const { resolveAssetSlots } = await import('../../../../src/main/features/cognition_kernel');
    const bound = await resolveAssetSlots(userId, [{ slot: '周报-内容模板', assetType: 'template', title: '周报模板', required: false }]);
    expect(bound.bound[0]).toMatchObject({ slot: '周报-内容模板', assetId: 'skill-weekly-template', version: '1' });
    const missing = await resolveAssetSlots(userId, [{ slot: '周报-内容模板', assetType: 'template', title: '不存在的模板', required: false }]);
    expect(missing.missing[0]).toMatchObject({ slot: '周报-内容模板', reason: 'no_value', required: false });
  });
});

describe('checkTaskFields 三轴体检与回执', () => {
  it('三轴合并：本体轴缺口进 gaps，资产缺失不进 gaps；回执覆盖三轴；filled 事件闭环可读', async () => {
    await seedOntology();
    await seedWeeklyTemplateSkill();
    const kernel = await import('../../../../src/main/features/cognition_kernel');
    const check = await kernel.checkTaskFields(userId, kernel.TASK_FIELD_PACKS.weekly_report, projectContext, { '周报-固定接收人': '项目甲' });
    expect(check.ontology?.bound.map(hit => hit.slot)).toContain('周报-固定接收人');
    expect(check.assets?.bound.map(hit => hit.slot)).toContain('周报-内容模板');
    expect(check.gaps.every(gap => gap.axis === 'personal' || gap.axis === 'ontology')).toBe(true);
    expect(check.totalCount).toBe(5);

    const receipt = await kernel.recordCognitionBoundReceipt(userId, 'turn-77', 'weekly_report', check);
    expect(receipt?.taskRunId).toBe('turn-77');
    const axes = new Set(receipt!.bound.map(ref => ref.axis));
    expect(axes).toEqual(new Set(['ontology', 'asset']));
    const stored = await kernel.listCognitionBoundReceipts(userId, 'turn-77');
    expect(stored[0].bound.find(ref => ref.axis === 'ontology')).toMatchObject({
      moduleId: 'project-module',
      sourceId: expect.stringMatching(/^md-entity:project-module:/),
    });
    expect(stored[0].bound.find(ref => ref.axis === 'asset')).toMatchObject({ source: 'recall_asset', sourceId: 'skill-weekly-template' });

    // Previously saved filled events remain readable without a production writer.
    const { appendRecallJsonlRecord } = await import('../../../../src/main/features/cognition/store');
    await appendRecallJsonlRecord(userId, 'cognition-bound-receipts', 'events', {
      ...receipt!, id: 'cbound-history77', status: 'filled', missing: [],
      bound: [receipt!.bound.find(ref => ref.axis === 'ontology')!], boundCount: 1, totalCount: 1,
    });
    const all = await kernel.listCognitionBoundReceipts(userId, 'turn-77');
    expect(all.filter(record => record.status === 'filled')).toHaveLength(1);
    expect(all.filter(record => record.status === 'checked')).toHaveLength(1);
  });

  it('P0 历史 axis=personal 回执在新读侧继续可读', async () => {
    const { recordCognitionBoundReceipt, listCognitionBoundReceipts, checkTaskFields } = await import('../../../../src/main/features/cognition_kernel');
    const check = await checkTaskFields(userId, { id: 'synthetic_task', title: '合成任务', fields: [{ fieldName: '姓名' }] });
    await recordCognitionBoundReceipt(userId, 'turn-p0', 'synthetic_task', check);
    const listed = await listCognitionBoundReceipts(userId, 'turn-p0');
    expect(listed[0].missing.map(ref => ref.axis)).toEqual(['personal']);
    expect(listed[0].bound).toEqual([]);
  });
});

describe('resolveOntologySlots ONTOLOGY.md 原生解析', () => {
  it('resolves rule and fact slots from active ONTOLOGY.md and enforces project scope & duplicate disambiguation', async () => {
    const { createOntologyMd, mutateOntologyMd } = await import('../../../../src/main/features/cognition/ontology-md/store');
    await createOntologyMd(userId, {
      id: 'proj-md',
      title: '项目协作本体',
      scope: 'project',
      scopeId: 'project-a',
      access: 'task',
    });
    await mutateOntologyMd(userId, 'proj-md', {
      kind: 'upsertEntity',
      name: '项目甲',
      entityType: '项目',
      relations: [{ predicate: '接收周报', target: '王芳', targetKind: 'entity', status: '当前', sources: [] }],
      facts: [],
    });
    await mutateOntologyMd(userId, 'proj-md', {
      kind: 'upsertRule',
      title: '周报包含进展和风险',
      body: '周报应包含本周进展及风险',
    });
    await createOntologyMd(userId, {
      id: 'dup-md',
      title: '重复命名测试',
      scope: 'personal',
      access: 'task',
    });
    await mutateOntologyMd(userId, 'dup-md', {
      kind: 'upsertEntity',
      name: '李明',
      entityType: '人物',
      summary: '研发部',
    });
    await mutateOntologyMd(userId, 'proj-md', {
      kind: 'upsertEntity',
      name: '李明',
      entityType: '人物',
      summary: '销售部',
    });

    const { resolveOntologySlots } = await import('../../../../src/main/features/cognition_kernel');
    const ok = await resolveOntologySlots(userId, [
      { slot: '周报-固定接收人', kind: 'fact', relation: '接收周报', subjectRequired: true },
      { slot: '周报-适用要求', kind: 'rule', ruleKeyword: '周报', required: false },
    ], { context: projectContext, subjects: { '周报-固定接收人': '项目甲' } });
    expect(ok.missing).toEqual([]);
    expect(ok.bound.find((b) => b.kind === 'fact')).toMatchObject({
      moduleId: 'proj-md',
      recordId: expect.stringMatching(/^md-entity:proj-md:/),
      truth: 'true',
    });
    expect(ok.bound.find((b) => b.kind === 'rule')).toMatchObject({
      moduleId: 'proj-md',
      recordId: expect.stringMatching(/^md-rule:proj-md:/),
    });

    const outOfScope = await resolveOntologySlots(userId, [
      { slot: 's', kind: 'fact', relation: '接收周报', subjectRequired: true },
    ], { context: { projectId: 'project-other' }, subjects: { s: '项目甲' } });
    expect(outOfScope.bound).toEqual([]);
    expect(outOfScope.missing[0]).toMatchObject({ reason: 'not_authorized' });

    const ambiguous = await resolveOntologySlots(userId, [
      { slot: 's', kind: 'fact', relation: '接收周报', subjectRequired: true },
    ], { context: projectContext, subjects: { s: '李明' } });
    expect(ambiguous.bound).toEqual([]);
    expect(ambiguous.missing[0]?.note).toContain('同名对象有 2 个');
  });
});
