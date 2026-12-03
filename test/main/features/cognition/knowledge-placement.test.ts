import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

vi.mock('../../../../src/main/logger', () => ({ createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }) }));

let root: string;
let previous: string | undefined;
const uid = 'knowledge-placement-user';
const AT = '2026-11-01T00:00:00.000Z';

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'cogseed-knowledge-placement-'));
  previous = process.env.COGSEED_WORKSPACE_ROOT;
  process.env.COGSEED_WORKSPACE_ROOT = root;
  vi.resetModules();
});
afterEach(() => {
  process.env.COGSEED_WORKSPACE_ROOT = previous;
  fs.rmSync(root, { recursive: true, force: true });
});

function objectRecord(id: string, title: string, statement: string, extra: Record<string, unknown> = {}) {
  return {
    id, kind: 'assertion', home: 'ontology', origin: 'import', title, statement,
    status: 'active', version: 1, createdAt: AT, updatedAt: AT, scope: 'general',
    assetType: 'cognition', evidenceRefs: [], ...extra,
  };
}

function moduleRecord(id: string, name: string) {
  return {
    id, kind: 'module', version: 1, status: 'active', access: 'task', createdAt: AT, updatedAt: AT,
    source: { kind: 'legacy', label: 'seed' }, name, description: name, scope: { kind: 'personal' },
  };
}

function definitionRecord(id: string, moduleId: string, name: string, extra: Record<string, unknown> = {}) {
  return {
    id, kind: 'definition', moduleId, version: 1, status: 'active', access: 'task', createdAt: AT, updatedAt: AT,
    source: { kind: 'legacy', label: 'seed' }, name, description: name,
    definitionKind: 'attribute', subjectTypes: ['type-person'], objectTypes: [],
    valueType: 'text', cardinality: 'one', cardinalityAnchor: 'subject', ...extra,
  };
}

function seedStore(): void {
  const personalStatement = '用户负责 CogSeed 的本体与认知资产模块。';
  const objects: Record<string, unknown> = {
    'aa-2db0703fbf29d64c9fb1ef48': objectRecord('aa-2db0703fbf29d64c9fb1ef48', '技术表达与解释规范',
      '首次出现的标识符补一句白话解释，说明作用和来源。', { kind: 'rule', assetType: 'rule', forbiddenWhen: ['用户只要求原始字段、代码或逐字摘录'] }),
    'aa-91ca0783796682f907e413f2': objectRecord('aa-91ca0783796682f907e413f2', '公开演示PPT须有高设计感',
      '面向公开演示的 PPT 必须有插画、背景与配图，不能只是白底黑字。', { applicableWhen: ['制作公开展示 PPT'] }),
    'aa-e762568c1cf16f5c22423582': objectRecord('aa-e762568c1cf16f5c22423582', '解释问题须从最底层概念讲起',
      '解释问题时从最底层概念开始，逐层推导到目标知识。', { forbiddenWhen: ['用户明确要求只给结论或简短回答'] }),
    'aa-20e87048a37887c4580f097a': objectRecord('aa-20e87048a37887c4580f097a', '用户当前主攻记忆体系',
      '截至 2026-11-05，用户当前主要开发的是记忆体系。'),
    'aa-a860d2ac574b36af3beb38ec': objectRecord('aa-a860d2ac574b36af3beb38ec', '本体与认知资产底层一体',
      '本体与认知资产在存储层是一体的，对外读写入口分为两套。'),
    'aa-64e170f26d3311a82e22d95e': objectRecord('aa-64e170f26d3311a82e22d95e', '用户负责本体与认知资产模块',
      personalStatement, {
        assetType: 'personal',
        ontologyRefs: [
          { groupId: 'mod-personal', moduleId: 'mod-personal', recordId: 'assert-user-owns-ontology-cognition', versionPolicy: 'current' },
          { groupId: 'mod-personal', moduleId: 'mod-personal', recordId: 'rule-user-ontology-cognition-dev', versionPolicy: 'current', sharedBody: true },
        ],
      }),
  };
  const records: Record<string, unknown> = {
    'mod-personal': moduleRecord('mod-personal', '个人画像'),
    'csmodel-cognition-module': moduleRecord('csmodel-cognition-module', 'CogSeed · 认知资产与记忆'),
    'type-person': definitionRecord('type-person', 'mod-personal', '人物（用户本人）', {
      definitionKind: 'type', subjectTypes: [], cardinalityAnchor: 'subject',
    }),
    'ent-user': {
      id: 'ent-user', kind: 'entity', moduleId: 'mod-personal', typeId: 'type-person', version: 1,
      status: 'active', access: 'task', createdAt: AT, updatedAt: AT, source: { kind: 'legacy', label: 'seed' },
      name: 'Zian-Anson（用户本人）', description: '用户本人', aliases: ['本人'], identityStatus: 'confirmed',
    },
    'def-personal-responsibility-area': definitionRecord('def-personal-responsibility-area', 'mod-personal', '负责领域', { cardinality: 'many' }),
    'assert-user-owns-ontology-cognition': {
      id: 'assert-user-owns-ontology-cognition', kind: 'assertion', moduleId: 'mod-personal', version: 1,
      status: 'active', access: 'task', createdAt: AT, updatedAt: AT,
      source: { kind: 'legacy', label: 'seed', refs: [{ kind: 'asset', id: 'aa-64e170f26d3311a82e22d95e' }] },
      subjectId: 'ent-user', definitionId: 'def-personal-responsibility-area',
      object: { kind: 'literal', valueType: 'text', value: 'CogSeed 的本体与认知资产模块' },
      validity: { from: '2026-11-08', until: null, precision: 'day', timezone: 'Asia/Shanghai' },
    },
    'rule-user-ontology-cognition-dev': {
      id: 'rule-user-ontology-cognition-dev', kind: 'rule', moduleId: 'mod-personal', version: 1,
      status: 'active', access: 'task', createdAt: AT, updatedAt: AT,
      source: { kind: 'legacy', label: 'seed', refs: [{ kind: 'asset', id: 'aa-64e170f26d3311a82e22d95e' }] },
      name: '本体与认知资产讨论中视用户为该模块开发者', requirement: personalStatement,
      strength: 'default', condition: null, effect: { kind: 'note' }, exception: '',
    },
  };
  const store = {
    schemaVersion: 1,
    objects,
    appliedDeltas: {},
    appliedOrder: [],
    updatedAt: AT,
    ontology: { schemaVersion: 1, ownerId: uid, revision: 7, records, history: [], receipts: {} },
    compatibility: {
      mode: 'unified', revision: 1, records: { candidates: {} }, po: { groups: [], trash: [] },
      pendingProjection: false, migratedAt: AT,
      assetRetirement: { version: 1, at: AT, retiredIds: Object.keys(objects), templateSkillId: 'cognition-asset-template' },
    },
  };
  const dir = path.join(root, uid, 'cloud', 'cognition');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'cognition-store.json'), JSON.stringify(store, null, 2));
}

async function modules() {
  const [placement, store, service, compat] = await Promise.all([
    import('../../../../src/main/features/cognition/knowledge-placement'),
    import('../../../../src/main/features/cognition_kernel/store'),
    import('../../../../src/main/features/cognition/ontology/service'),
    import('../../../../src/main/features/cognition/object-compat'),
  ]);
  return { placement, store, service, compat };
}

describe('扁平知识归入本体模块', () => {
  it('dry-run 只报告计划，不写盘', async () => {
    seedStore();
    const { placement } = await modules();
    const before = fs.readFileSync(path.join(root, uid, 'cloud', 'cognition', 'cognition-store.json'), 'utf8');

    const report = await placement.placeKnowledgeIntoOntology(uid, { dryRun: true });

    expect(report.errors).toEqual([]);
    expect(report.plannedRecords).toHaveLength(9);
    expect(report.plannedLinks).toHaveLength(5);
    expect(report.created).toEqual([]);
    expect(report.linked).toEqual([]);
    const after = fs.readFileSync(path.join(root, uid, 'cloud', 'cognition', 'cognition-store.json'), 'utf8');
    expect(after).toBe(before);
  });

  it('创建规则/事实记录并回链对象，重复执行幂等', async () => {
    seedStore();
    const { placement, store } = await modules();

    const first = await placement.placeKnowledgeIntoOntology(uid, { dryRun: false });
    expect(first.errors).toEqual([]);
    expect(first.created).toHaveLength(9);
    expect(new Set(first.linked)).toEqual(new Set([
      'aa-2db0703fbf29d64c9fb1ef48', 'aa-91ca0783796682f907e413f2', 'aa-e762568c1cf16f5c22423582',
      'aa-20e87048a37887c4580f097a', 'aa-a860d2ac574b36af3beb38ec',
    ]));

    const doc = store.loadCognitionStoreSync(uid);
    const technical = doc.ontology!.records['rule-cognition-technical-expression'] as Record<string, unknown>;
    expect(technical).toMatchObject({ kind: 'rule', moduleId: 'mod-personal', strength: 'default' });
    expect(technical.requirement).toBe(doc.objects['aa-2db0703fbf29d64c9fb1ef48'].statement);
    expect(technical.source).toMatchObject({ kind: 'user', refs: [{ kind: 'asset', id: 'aa-2db0703fbf29d64c9fb1ef48' }] });
    expect(technical.applicableWhen).toEqual(doc.objects['aa-2db0703fbf29d64c9fb1ef48'].applicableWhen);
    expect(technical.conversationGuidance).toBe(doc.objects['aa-2db0703fbf29d64c9fb1ef48'].statement);
    const ppt = doc.ontology!.records['rule-cognition-ppt-visual-design'] as Record<string, unknown>;
    expect(ppt.requirement).toBe(doc.objects['aa-91ca0783796682f907e413f2'].statement);
    expect(ppt.applicableWhen).toEqual(doc.objects['aa-91ca0783796682f907e413f2'].applicableWhen);
    expect(ppt.conversationGuidance).toBe(doc.objects['aa-91ca0783796682f907e413f2'].statement);
    const bottomUp = doc.ontology!.records['rule-cognition-bottom-up-explanation'] as Record<string, unknown>;
    expect(bottomUp.exception).toContain('只给结论');
    expect(bottomUp.requirement).toBe(doc.objects['aa-e762568c1cf16f5c22423582'].statement);
    expect(bottomUp.forbiddenWhen).toEqual(doc.objects['aa-e762568c1cf16f5c22423582'].forbiddenWhen);
    expect(bottomUp.conversationGuidance).toBe(doc.objects['aa-e762568c1cf16f5c22423582'].statement);

    const focus = doc.ontology!.records['assert-personal-current-focus'] as Record<string, unknown>;
    expect(focus).toMatchObject({ kind: 'assertion', moduleId: 'mod-personal', subjectId: 'ent-user', definitionId: 'def-personal-current-focus' });
    expect(focus.object).toEqual({ kind: 'literal', valueType: 'text', value: '记忆体系' });
    expect(focus.validity).toMatchObject({ from: '2026-11-05' });
    const twoHomes = doc.ontology!.records['assert-cognition-two-homes'] as Record<string, unknown>;
    expect(twoHomes).toMatchObject({ kind: 'assertion', moduleId: 'csmodel-cognition-module', subjectId: 'ent-cogseed-ontology-cognition' });
    expect((twoHomes.object as Record<string, unknown>).value).toBe('底层一体，接口两张皮');
    expect(doc.ontology!.records['ent-cogseed-ontology-cognition']).toMatchObject({ kind: 'entity', typeId: 'type-cogseed-ontology-cognition' });

    for (const id of ['aa-2db0703fbf29d64c9fb1ef48', 'aa-91ca0783796682f907e413f2', 'aa-e762568c1cf16f5c22423582']) {
      const refs = doc.objects[id].ontologyRefs as Array<Record<string, unknown>>;
      expect(refs).toContainEqual(expect.objectContaining({ recordId: expect.any(String), sharedBody: true }));
    }
    const focusRefs = doc.objects['aa-20e87048a37887c4580f097a'].ontologyRefs as Array<Record<string, unknown>>;
    expect(focusRefs).toContainEqual(expect.objectContaining({ recordId: 'assert-personal-current-focus', versionPolicy: 'current' }));
    expect(focusRefs.some((ref) => ref.sharedBody === true)).toBe(false);

    const second = await placement.placeKnowledgeIntoOntology(uid, { dryRun: false });
    expect(second.errors).toEqual([]);
    expect(second.created).toEqual([]);
    expect(second.plannedRecords).toEqual([]);
    expect(second.linked).toEqual([]);
    const after = store.loadCognitionStoreSync(uid);
    expect(Object.keys(after.ontology!.records).sort()).toEqual(Object.keys(doc.ontology!.records).sort());
  });

  it('verify 校验 9 条记录与 6 条对象关联', async () => {
    seedStore();
    const { placement } = await modules();
    await placement.placeKnowledgeIntoOntology(uid, { dryRun: false });

    const result = placement.verifyKnowledgePlacement(uid);
    expect(result.ok).toBe(true);
    expect(result.checked).toBe(9);
    expect(result.errors).toEqual([]);
  });

  it('为既有规则补回本体条件，重复执行幂等', async () => {
    seedStore();
    const { placement, service, store } = await modules();
    await placement.placeKnowledgeIntoOntology(uid, { dryRun: false });

    const before = service.readOntologyDocument(uid);
    const rule = before.records['rule-cognition-ppt-visual-design'] as Record<string, unknown>;
    await service.commitOntologyCommand(uid, {
      commandId: 'strip-ppt-guidance',
      expectedRevision: before.revision,
      actions: [{
        intent: 'update', recordId: rule.id, expectedVersion: Number(rule.version),
        patch: { applicableWhen: [], conversationGuidance: '' }, sourceLabel: 'test',
      }],
    });
    expect(placement.verifyKnowledgePlacement(uid).errors).toEqual(expect.arrayContaining([
      'rule applicable conditions differ from cognition object: rule-cognition-ppt-visual-design',
      'rule conversation guidance differs from cognition object: rule-cognition-ppt-visual-design',
    ]));

    const restored = await placement.placeKnowledgeIntoOntology(uid, { dryRun: false });
    expect(restored.errors).toEqual([]);
    expect(restored.updated).toEqual(['rule-cognition-ppt-visual-design']);
    const doc = store.loadCognitionStoreSync(uid);
    const object = doc.objects['aa-91ca0783796682f907e413f2'];
    const after = service.readOntologyDocument(uid).records['rule-cognition-ppt-visual-design'] as Record<string, unknown>;
    expect(after.applicableWhen).toEqual(object.applicableWhen);
    expect(after.conversationGuidance).toBe(object.statement);
    expect(placement.verifyKnowledgePlacement(uid).ok).toBe(true);

    const repeated = await placement.placeKnowledgeIntoOntology(uid, { dryRun: false });
    expect(repeated.updated).toEqual([]);
    expect(repeated.plannedUpdates).toEqual([]);
  });

  it('对象解析优先给共享规则，供引用卡跳到正文', async () => {
    seedStore();
    const { placement, compat } = await modules();
    await placement.placeKnowledgeIntoOntology(uid, { dryRun: false });

    expect(compat.resolveKnowledgeTarget(uid, 'aa-e762568c1cf16f5c22423582')).toMatchObject({
      home: 'ontology', id: 'aa-e762568c1cf16f5c22423582',
      moduleId: 'mod-personal', recordId: 'rule-cognition-bottom-up-explanation',
    });
    expect(compat.resolveKnowledgeTarget(uid, 'aa-64e170f26d3311a82e22d95e')).toMatchObject({
      home: 'ontology', moduleId: 'mod-personal', recordId: 'rule-user-ontology-cognition-dev',
    });
  });

  it('退休后更新关联规则不再因旧资产兼容表缺失而报错', async () => {
    seedStore();
    const { placement, service } = await modules();
    await placement.placeKnowledgeIntoOntology(uid, { dryRun: false });

    const doc = service.readOntologyDocument(uid);
    const rule = doc.records['rule-cognition-ppt-visual-design'] as Record<string, unknown>;
    await expect(service.commitOntologyCommand(uid, {
      commandId: 'test-rule-exception-update',
      expectedRevision: doc.revision,
      actions: [{
        intent: 'update', recordId: rule.id, expectedVersion: rule.version,
        patch: { exception: '测试例外' }, sourceLabel: 'test',
      }],
    })).resolves.toBeTruthy();
    const updated = service.readOntologyDocument(uid).records['rule-cognition-ppt-visual-design'] as Record<string, unknown>;
    expect(updated.exception).toBe('测试例外');
  });
});
