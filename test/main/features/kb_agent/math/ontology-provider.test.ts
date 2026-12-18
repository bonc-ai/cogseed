import { describe, expect, it, vi } from 'vitest';
import { readMathOntology } from '../../../../../src/main/features/kb_agent/math/ontology-provider';

const moduleRow = {
  id: 'math',
  name: '高等数学',
  scope: { kind: 'personal' as const },
};

const entity = (
  id: string,
  name: string,
  description: string,
  aliases: string[] = [],
) => ({
  id,
  kind: 'entity' as const,
  moduleId: 'math',
  typeId: 'math-concept',
  name,
  description,
  aliases,
  identityStatus: 'confirmed' as const,
  version: 2,
  status: 'active' as const,
  access: 'task' as const,
  certainty: 'confirmed' as const,
  createdAt: '2026-11-20T00:00:00Z',
  updatedAt: '2026-11-20T00:00:00Z',
  source: { kind: 'user' as const, label: 'math-seed' },
});

function queryResult(overrides: Record<string, unknown> = {}) {
  return {
    query: '求闭区间最大值和最小值',
    at: '2026-11-23',
    modules: [moduleRow],
    revision: 9,
    records: [
      entity('concept-function', '函数', '定义域到值域的映射。', ['function']),
      entity('concept-derivative', '导数', '函数在一点的瞬时变化率。', ['derivative']),
      entity('concept-stationary', '驻点', '一阶导数为零的点。', ['critical point']),
      entity('concept-extremum', '极值', '局部范围内的最大或最小值。', ['extremum']),
      entity('concept-endpoint', '端点', '闭区间的边界点。', ['endpoint']),
      entity('concept-closed-extrema', '闭区间最值', '闭区间上的全局最大值或最小值。', ['closed interval extrema']),
      {
        ...entity('definition-continuity', '连续性', '函数在区间上连续。', ['continuous']),
        kind: 'definition' as const,
        definitionKind: 'attribute' as const,
        subjectTypes: ['math-concept'],
        objectTypes: [],
        valueType: 'boolean' as const,
        cardinality: 'one' as const,
        cardinalityAnchor: 'subject' as const,
      },
    ],
    facts: [
      {
        match: 'matched' as const,
        statement: '闭区间连续函数最值定理：连续函数在闭区间上必取得最大值和最小值。',
        validity: { from: null, until: null, precision: 'day', timezone: 'Asia/Shanghai' },
        module: { id: 'math', name: '高等数学' },
        citation: '[[ontology:math/theorem-extrema@3]]',
        source: { recordId: 'theorem-extrema', version: 3, label: '最值定理', kind: 'user' as const },
      },
      {
        match: 'matched' as const,
        statement: "幂函数求导公式：(x^n)' = n x^(n-1)。",
        validity: { from: null, until: null, precision: 'day', timezone: 'Asia/Shanghai' },
        module: { id: 'math', name: '高等数学' },
        citation: '[[ontology:math/formula-power@2]]',
        source: { recordId: 'formula-power', version: 2, label: '幂函数求导公式', kind: 'user' as const },
      },
    ],
    uncertainFacts: [],
    rules: [
      {
        name: '闭区间最值方法',
        requirement: '求导后必须比较驻点和端点。',
        strength: 'required' as const,
        match: 'matched' as const,
        exception: '',
        applicableWhen: ['闭区间最值题'],
        effect: { kind: 'note' as const },
        module: { id: 'math', name: '高等数学' },
        citation: '[[ontology:math/method-closed-extrema@4]]',
        source: { recordId: 'method-closed-extrema', version: 4, label: '方法', kind: 'user' as const },
      },
      {
        name: '易错点：忘记比较端点',
        requirement: '只比较驻点会漏掉端点最值。',
        strength: 'required' as const,
        match: 'matched' as const,
        exception: '',
        effect: { kind: 'note' as const },
        module: { id: 'math', name: '高等数学' },
        citation: '[[ontology:math/mistake-endpoint@2]]',
        source: { recordId: 'mistake-endpoint', version: 2, label: '错因', kind: 'user' as const },
      },
    ],
    conflicts: [{
      key: 'endpoint-policy',
      values: ['必须比较端点', '无需比较端点'],
      state: 'confirmed' as const,
      sources: [
        { value: '必须比较端点', match: 'matched', recordId: 'method-closed-extrema', moduleId: 'math', version: 4, sourceKind: 'user' },
        { value: '无需比较端点', match: 'matched', recordId: 'legacy-rule', moduleId: 'math', version: 1, sourceKind: 'user' },
      ],
      omittedSourceCount: 0,
    }],
    conflictsComplete: true,
    searchTruncated: false,
    truncated: { facts: 0, uncertainFacts: 0, rules: 0, modules: 0, records: 0 },
    scopeExcluded: { ownerOnly: { modules: 0, records: 0 }, otherScope: { modules: 0, records: 0 } },
    queryScope: 'task_topic_search_not_owner_inventory' as const,
    sourceCoverage: { complete: true },
    useBoundary: 'test',
    readRefs: [],
    ...overrides,
  } as any;
}

describe('readMathOntology', () => {
  it('expands a closed-interval query and classifies theorem/formula/method/mistake records', async () => {
    const runQuery = vi.fn().mockResolvedValue(queryResult());
    const result = await readMathOntology({
      userId: 'u1',
      query: '求闭区间最大值和最小值',
      at: '2026-11-23',
      spaceId: 'space-1',
      maxRecords: 12,
    }, { runQuery });

    expect(runQuery).toHaveBeenCalledWith(expect.objectContaining({
      userId: 'u1',
      query: '求闭区间最大值和最小值',
      purpose: 'kb_qa',
      taskKind: 'closed-interval-extrema',
      context: expect.objectContaining({ workspaceId: 'space-1', operation: 'inspect' }),
    }));
    expect(runQuery.mock.calls[0][0].queries).toContain('闭区间最值 连续性 导数 驻点 极值 端点');
    expect(result.records).toEqual(expect.arrayContaining([
      expect.objectContaining({ recordId: 'theorem-extrema', domainKind: 'theorem' }),
      expect.objectContaining({ recordId: 'formula-power', domainKind: 'formula' }),
      expect.objectContaining({ recordId: 'method-closed-extrema', domainKind: 'method' }),
      expect.objectContaining({ recordId: 'mistake-endpoint', domainKind: 'mistake-rule' }),
      expect.objectContaining({ recordId: 'concept-stationary', recordType: 'entity' }),
    ]));
    expect(result.modules[0]).toMatchObject({ moduleId: 'math', version: 9, visibility: 'personal' });
  });

  it('emits prerequisite, applies-to and conflict relations with bounded evidence', async () => {
    const result = await readMathOntology({
      userId: 'u1',
      query: '求闭区间最大值和最小值',
      at: '2026-11-23',
      maxRecords: 20,
    }, { runQuery: async () => queryResult() });

    expect(result.relations).toEqual(expect.arrayContaining([
      { fromRecordId: 'concept-derivative', relation: 'prerequisite', toRecordId: 'concept-stationary' },
      { fromRecordId: 'concept-stationary', relation: 'prerequisite', toRecordId: 'concept-extremum' },
      { fromRecordId: 'method-closed-extrema', relation: 'applies-to', toRecordId: 'concept-closed-extrema' },
      { fromRecordId: 'method-closed-extrema', relation: 'conflicts-with', toRecordId: 'legacy-rule' },
    ]));
    expect(result.conflicts).toEqual([expect.objectContaining({
      key: 'endpoint-policy',
      state: 'confirmed',
      values: ['必须比较端点', '无需比较端点'],
      recommendation: 'review_sources',
      sources: expect.arrayContaining([
        expect.objectContaining({
          recordId: 'method-closed-extrema',
          moduleId: 'math',
          version: 4,
        }),
      ]),
    })]);
  });

  it('returns an explicit ontology degradation when the query fails', async () => {
    const result = await readMathOntology({
      userId: 'u1',
      query: '什么是驻点',
      at: '2026-11-23',
    }, {
      runQuery: async () => {
        throw new Error('ontology unavailable');
      },
    });
    expect(result).toEqual({
      query: '什么是驻点',
      modules: [],
      records: [],
      degradationReason: 'query_error',
    });
  });

  it('derives entity types, relatedConcepts, and prerequisite edges from ONTOLOGY.md fact rows', async () => {
    const result = await readMathOntology({
      userId: 'u1',
      query: '导数与驻点',
      at: '2026-12-14',
      maxRecords: 10,
    }, {
      runQuery: async () => queryResult({
        records: [],
        rules: [],
        facts: [
          {
            match: 'matched' as const,
            statement: '导数 · 简介 · 函数在一点的瞬时变化率',
            validity: { from: '2026-12-14', until: null, precision: 'day', timezone: 'UTC' },
            module: { id: 'math', name: '高等数学' },
            citation: '[[ontology:math/md-entity:math:导数@2]]',
            source: { recordId: 'md-entity:math:导数', version: 2, label: 'math', kind: 'user' as const },
          },
          {
            match: 'matched' as const,
            statement: '驻点 · 简介 · 一阶导数为零的点',
            validity: { from: '2026-12-14', until: null, precision: 'day', timezone: 'UTC' },
            module: { id: 'math', name: '高等数学' },
            citation: '[[ontology:math/md-entity:math:驻点@2]]',
            source: { recordId: 'md-entity:math:驻点', version: 2, label: 'math', kind: 'user' as const },
          },
        ],
      }),
    });

    expect(result.records).toEqual(expect.arrayContaining([
      expect.objectContaining({
        recordId: 'md-entity:math:导数',
        recordType: 'entity',
        relatedConcepts: ['函数', '导数'],
      }),
      expect.objectContaining({
        recordId: 'md-entity:math:驻点',
        recordType: 'entity',
        relatedConcepts: ['导数', '驻点'],
      }),
    ]));
    expect(result.relations).toEqual(expect.arrayContaining([
      {
        fromRecordId: 'md-entity:math:导数',
        relation: 'prerequisite',
        toRecordId: 'md-entity:math:驻点',
      },
    ]));
  });
});
