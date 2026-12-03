import { beforeEach, describe, expect, it, vi } from 'vitest';

const store = vi.hoisted(() => ({ doc: null as any }));
const semantic = vi.hoisted(() => ({ rank: vi.fn() }));

vi.mock('../../../../src/main/logger', () => ({
  createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));

vi.mock('../../../../src/main/features/cognition/ontology/service', () => ({
  readOntologyView: async () => store.doc,
}));

vi.mock('../../../../src/main/features/cognition/ontology/source-admission', () => ({
  assessOntologySources: async () => new Map(),
}));

vi.mock('../../../../src/main/features/cognition/ontology/query-receipt', () => ({
  recordOntologyQueryReadReceipt: async () => undefined,
}));

vi.mock('../../../../src/main/features/cognition/ontology/semantic-candidates', () => ({
  rankOntologyRuleCandidates: (...args: unknown[]) => semantic.rank(...args),
}));

import { readTaskRuleDigest } from '../../../../src/main/features/cognition/ontology/task-rule-digest';

const base = {
  version: 1,
  status: 'active',
  access: 'task',
  certainty: 'confirmed',
  createdAt: null,
  updatedAt: '2026-11-18T00:00:00.000Z',
  source: { kind: 'user', label: '用户确认' },
};

const moduleRecord = (id = 'm', overrides: Record<string, any> = {}) => ({
  ...base, id, kind: 'module', name: '模块', description: '', scope: { kind: 'personal' }, ...overrides,
});

const ruleRecord = (id: string, overrides: Record<string, any> = {}) => ({
  ...base,
  id,
  kind: 'rule',
  moduleId: 'm',
  name: `规则${id}`,
  requirement: 'RULE_BODY_MARKER',
  strength: 'default',
  condition: null,
  effect: { kind: 'note' },
  exception: '',
  ...overrides,
});

const docOf = (...records: Array<Record<string, any>>) => ({
  ownerId: 'u1',
  revision: 1,
  history: [],
  records: Object.fromEntries(records.map((record) => [record.id, record])),
}) as any;

beforeEach(() => {
  semantic.rank.mockReset();
  store.doc = docOf(moduleRecord(), ruleRecord('target', { name: '收口规则', requirement: '任何任务的收口都应给出可定位的证据' }));
});

describe('readTaskRuleDigest semantic fallback', () => {
  it('adds semantic candidates when lexical digest is empty', async () => {
    semantic.rank.mockImplementation(async (_userId: string, _goal: string, rules: any[]) => ({
      candidates: rules.filter((rule) => rule.id === 'target').map((rule) => ({ rule, score: 0.55 })),
      degraded: false,
    }));
    const digest = await readTaskRuleDigest('u1', { goal: '完全无关的问法', at: '2026-11-18' });
    expect(digest.complete).toBe(true);
    expect(digest.rules).toHaveLength(1);
    expect(digest.rules[0]).toMatchObject({
      name: '收口规则',
      retrieval: 'semantic',
      semanticScore: 0.55,
      citation: '[[ontology:m/target@1]]',
    });
  });

  it('does not call the semantic ranker when lexical digest already hits', async () => {
    store.doc = docOf(moduleRecord(), ruleRecord('workload', { name: '工作量统计口径', requirement: '工时按有效工作小时计算' }));
    const digest = await readTaskRuleDigest('u1', { goal: '工作量统计工时怎么算', at: '2026-11-18' });
    expect(digest.rules.length).toBeGreaterThan(0);
    expect(digest.rules.every((rule) => rule.retrieval === undefined)).toBe(true);
    expect(semantic.rank).not.toHaveBeenCalled();
  });
});