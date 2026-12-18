import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ontologyRecordIdForAsset,
  resolveStandingPreferenceGuidance,
} from '../../../../src/main/features/recall/standing-preference-guidance';

const asset = {
  statement: '兼容资产正文',
  applicableWhen: ['兼容适用条件'],
  forbiddenWhen: ['兼容禁用条件'],
  ontologyRefs: [{
    groupId: 'mod-personal', moduleId: 'mod-personal', recordId: 'rule-preference',
    versionPolicy: 'current' as const, sharedBody: true as const,
  }],
};

function rule(overrides: Record<string, unknown> = {}) {
  return {
    id: 'rule-preference', kind: 'rule', moduleId: 'mod-personal', version: 1,
    status: 'active', access: 'task', createdAt: null, updatedAt: null,
    source: { kind: 'legacy', label: 'seed' }, name: '偏好规则',
    requirement: '本体规则正文', strength: 'default', condition: null,
    effect: { kind: 'note' }, exception: '',
    ...overrides,
  };
}

function moduleRecord(overrides: Record<string, unknown> = {}) {
  return {
    id: 'mod-personal', kind: 'module', version: 1, status: 'active', access: 'task',
    createdAt: null, updatedAt: null, source: { kind: 'legacy', label: 'seed' },
    name: '个人画像', description: '个人画像。', scope: { kind: 'personal' }, ...overrides,
  };
}

function definitionRecord(overrides: Record<string, unknown> = {}) {
  return {
    id: 'def-relation', kind: 'definition', moduleId: 'mod-personal', version: 1,
    status: 'active', access: 'task', createdAt: null, updatedAt: null,
    source: { kind: 'legacy', label: 'seed' }, name: '存储与接口关系', description: '关系。',
    definitionKind: 'attribute', subjectTypes: ['type-person'], objectTypes: [],
    valueType: 'text', cardinality: 'one', cardinalityAnchor: 'subject', ...overrides,
  };
}

function assertionRecord(overrides: Record<string, unknown> = {}) {
  return {
    id: 'assert-two-homes', kind: 'assertion', moduleId: 'mod-personal', version: 1,
    status: 'active', access: 'task', createdAt: null, updatedAt: null,
    source: { kind: 'legacy', label: 'seed' }, subjectId: 'ent-user', definitionId: 'def-relation',
    object: { kind: 'literal', valueType: 'text', value: '底层一体，接口两张皮' },
    validity: { from: null, until: null, precision: 'day', timezone: 'Asia/Shanghai' },
    certainty: 'confirmed', ...overrides,
  };
}

const assertionAsset = {
  statement: '兼容资产正文',
  applicableWhen: ['兼容适用条件'],
  forbiddenWhen: ['兼容禁用条件'],
  ontologyRefs: [{
    groupId: 'mod-personal', moduleId: 'mod-personal', recordId: 'assert-two-homes',
    versionPolicy: 'current' as const,
  }],
};

function doc(records: Record<string, unknown>) {
  return { ontology: { schemaVersion: 1, ownerId: 'u', revision: 1, records, history: [], receipts: {} } } as never;
}

describe('长期偏好本体 guidance', () => {
  it('优先使用本体规则正文、条件与记录 ID', () => {
    const guidance = resolveStandingPreferenceGuidance(doc({
      'rule-preference': rule({
        applicableWhen: ['本体适用条件'], forbiddenWhen: ['本体禁用条件'],
        conversationGuidance: '本体对话正文',
      }),
    }), asset);

    expect(guidance).toMatchObject({
      recordId: 'rule-preference', status: 'active', source: 'ontology',
      body: '本体对话正文', applicableWhen: ['本体适用条件'], forbiddenWhen: ['本体禁用条件'],
    });
  });

  it('本体规则缺条件时不回退兼容资产条件', () => {
    const guidance = resolveStandingPreferenceGuidance(doc({ 'rule-preference': rule() }), asset);

    expect(guidance).toMatchObject({
      recordId: 'rule-preference', source: 'ontology', body: '本体规则正文',
    });
    expect(guidance.applicableWhen || []).toEqual([]);
    expect(guidance.forbiddenWhen || []).toEqual([]);
  });

  it('未归位时不回退兼容资产正文与条件', () => {
    const guidance = resolveStandingPreferenceGuidance(undefined, asset);

    expect(guidance).toMatchObject({
      recordId: 'rule-preference', status: 'missing', source: 'missing', body: '',
    });
    expect(guidance.applicableWhen || []).toEqual([]);
    expect(guidance.forbiddenWhen || []).toEqual([]);
  });

  it('共享正文规则优先于同对象的其他规则', () => {
    const guidance = resolveStandingPreferenceGuidance(doc({
      'rule-preference': rule({ applicableWhen: ['本体适用条件'] }),
      'rule-other': rule({ id: 'rule-other', name: '其他规则', requirement: '其他正文' }),
    }), {
      ...asset,
      ontologyRefs: [
        { groupId: 'mod-personal', moduleId: 'mod-personal', recordId: 'rule-other', versionPolicy: 'current' as const },
        asset.ontologyRefs[0],
      ],
    });

    expect(guidance.recordId).toBe('rule-preference');
    expect(guidance.body).toBe('本体规则正文');
  });

  it('citation 记录 ID 直接取共享正文指针', () => {
    expect(ontologyRecordIdForAsset(asset)).toBe('rule-preference');
    expect(ontologyRecordIdForAsset({ statement: '', ontologyRefs: [] })).toBeUndefined();
  });

  it('没有规则时读本体断言正文与记录 ID', () => {
    const guidance = resolveStandingPreferenceGuidance(doc({
      'mod-personal': moduleRecord(),
      'def-relation': definitionRecord(),
      'assert-two-homes': assertionRecord(),
    }), assertionAsset);

    expect(guidance).toMatchObject({
      recordId: 'assert-two-homes', status: 'active', source: 'ontology',
      body: '存储与接口关系：底层一体，接口两张皮', applicableWhen: [], forbiddenWhen: [],
    });
  });

  it('断言暂停时仍返回本体记录，交由上层省略', () => {
    const guidance = resolveStandingPreferenceGuidance(doc({
      'mod-personal': moduleRecord(),
      'def-relation': definitionRecord(),
      'assert-two-homes': assertionRecord({ status: 'paused' }),
    }), assertionAsset);

    expect(guidance).toMatchObject({
      recordId: 'assert-two-homes', status: 'paused', source: 'ontology',
      body: '存储与接口关系：底层一体，接口两张皮',
    });
  });

  it('规则与断言同时存在时规则优先', () => {
    const guidance = resolveStandingPreferenceGuidance(doc({
      'mod-personal': moduleRecord(),
      'def-relation': definitionRecord(),
      'assert-two-homes': assertionRecord(),
      'rule-preference': rule(),
    }), {
      ...assertionAsset,
      ontologyRefs: [
        assertionAsset.ontologyRefs[0],
        { groupId: 'mod-personal', moduleId: 'mod-personal', recordId: 'rule-preference', versionPolicy: 'current' as const },
      ],
    });

    expect(guidance.recordId).toBe('rule-preference');
    expect(guidance.body).toBe('本体规则正文');
  });

  describe('ONTOLOGY.md native guidance (readStandingPreferenceGuidance)', () => {
    let root: string;
    let previous: string | undefined;
    const uid = 'standing-guidance-md-user';

    beforeEach(() => {
      root = fs.mkdtempSync(path.join(os.tmpdir(), 'cogseed-standing-guidance-'));
      previous = process.env.COGSEED_WORKSPACE_ROOT;
      process.env.COGSEED_WORKSPACE_ROOT = root;
      vi.resetModules();
    });

    afterEach(() => {
      if (previous === undefined) delete process.env.COGSEED_WORKSPACE_ROOT;
      else process.env.COGSEED_WORKSPACE_ROOT = previous;
      fs.rmSync(root, { recursive: true, force: true });
    });

    it('resolves md-rule, md-entity, md-concept, and md: doc refs from ONTOLOGY.md, returning missing for retired ids', async () => {
      const { createOntologyMd, mutateOntologyMd, readOntologyMd } = await import('../../../../src/main/features/cognition/ontology-md/store');
      const { readStandingPreferenceGuidance: readMdGuidance } = await import('../../../../src/main/features/recall/standing-preference-guidance');
      await createOntologyMd(uid, { id: 'personal', title: '个人本体', description: '个人协作模型', scope: 'personal', access: 'task' });
      await mutateOntologyMd(uid, 'personal', {
        kind: 'upsertRule',
        title: '周报风格',
        condition: '撰写周报时',
        body: '先列结论再列细节。',
        exception: '口头简报除外',
      });
      await mutateOntologyMd(uid, 'personal', {
        kind: 'upsertEntity',
        name: '林工',
        entityType: '人物',
        summary: '负责核心引擎',
        facts: [{ key: '语言', value: '中文', status: '当前', sources: [] }],
      });
      await mutateOntologyMd(uid, 'personal', {
        kind: 'upsertConcept',
        name: '本体',
        description: '结构化认知文档',
        boundary: '仅存持久知识',
      });
      const parsed = readOntologyMd(uid, 'personal')!.parsed;
      const ruleRef = `md-rule:personal:${parsed.rules.find((r) => r.title === '周报风格')!.anchorId}`;
      const entityRef = `md-entity:personal:${parsed.entities.find((e) => e.name === '林工')!.anchorId}`;
      const conceptRef = `md-concept:personal:${parsed.concepts.find((c) => c.name === '本体')!.anchorId}`;

      expect(readMdGuidance(uid, { ontologyRefs: [{ groupId: 'personal', moduleId: 'personal', recordId: ruleRef, versionPolicy: 'current', sharedBody: true }] })).toMatchObject({
        recordId: ruleRef,
        status: 'active',
        source: 'ontology',
        body: '先列结论再列细节。',
        applicableWhen: ['撰写周报时'],
        forbiddenWhen: ['口头简报除外'],
      });

      expect(readMdGuidance(uid, { ontologyRefs: [{ groupId: 'personal', moduleId: 'personal', recordId: entityRef, versionPolicy: 'current' }] })).toMatchObject({
        recordId: entityRef,
        status: 'active',
        source: 'ontology',
        body: expect.stringContaining('负责核心引擎'),
      });

      expect(readMdGuidance(uid, { ontologyRefs: [{ groupId: 'personal', moduleId: 'personal', recordId: conceptRef, versionPolicy: 'current' }] })).toMatchObject({
        recordId: conceptRef,
        status: 'active',
        source: 'ontology',
        body: '结构化认知文档 · 仅存持久知识',
      });

      expect(readMdGuidance(uid, { ontologyRefs: [{ groupId: 'personal', moduleId: 'personal', recordId: 'md:personal', versionPolicy: 'current' }] })).toMatchObject({
        recordId: 'md:personal',
        status: 'active',
        source: 'ontology',
        body: '个人协作模型',
      });

      // Retired 6-table recordId without md- prefix falls back to missingGuidance.
      expect(readMdGuidance(uid, { ontologyRefs: [{ groupId: 'mod-personal', moduleId: 'mod-personal', recordId: 'rule-preference', versionPolicy: 'current' }] })).toEqual({
        recordId: 'rule-preference',
        status: 'missing',
        source: 'missing',
        body: '',
      });
    });
  });
});
