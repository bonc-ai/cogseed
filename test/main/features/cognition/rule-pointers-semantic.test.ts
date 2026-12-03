import { beforeEach, describe, expect, it, vi } from 'vitest';

const store = vi.hoisted(() => ({ doc: null as any }));
const semantic = vi.hoisted(() => ({ rank: vi.fn() }));

vi.mock('../../../../src/main/logger', () => ({
  createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));

vi.mock('../../../../src/main/features/cognition/ontology/service', () => ({
  readOntologyDocument: () => store.doc,
}));

vi.mock('../../../../src/main/features/cognition/ontology/semantic-candidates', () => ({
  rankOntologyRuleCandidates: (...args: unknown[]) => semantic.rank(...args),
}));

import {
  renderRulePointerLines,
  selectApplicableRulePointersWithSemantic,
} from '../../../../src/main/features/cognition/ontology/rule-pointers';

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

describe('selectApplicableRulePointersWithSemantic', () => {
  it('does not call the semantic ranker when lexical pointers already match', async () => {
    store.doc = docOf(moduleRecord(), ruleRecord('workload', { name: '工作量统计口径', applicableWhen: ['一切工作量与工时统计'] }));
    const selection = await selectApplicableRulePointersWithSemantic('u1', '做工作量统计时工时怎么算');
    expect(selection.pointers).toHaveLength(1);
    expect(selection.semanticPointers).toHaveLength(0);
    expect(semantic.rank).not.toHaveBeenCalled();
  });

  it('adds semantic candidates when lexical matching returns nothing', async () => {
    semantic.rank.mockImplementation(async (_userId: string, _query: string, rules: any[]) => ({
      candidates: rules.filter((rule) => rule.id === 'target').map((rule) => ({ rule, score: 0.6 })),
      degraded: false,
    }));
    const selection = await selectApplicableRulePointersWithSemantic('u1', '完全无关的问法');
    expect(selection.pointers).toHaveLength(0);
    expect(selection.semanticPointers).toHaveLength(1);
    expect(selection.semanticPointers[0]).toMatchObject({ recordId: 'target', match: 'semantic', score: 0.6 });
    expect(semantic.rank).toHaveBeenCalledTimes(1);
    const block = renderRulePointerLines({ pointers: selection.semanticPointers });
    expect(block).toContain('收口规则');
    expect(block).toContain('target');
  });

  it('keeps forbidden conditions out of semantic candidates', async () => {
    store.doc = docOf(moduleRecord(), ruleRecord('target', { name: '收口规则', requirement: '收口要证据', forbiddenWhen: ['完全无关'] }));
    semantic.rank.mockImplementation(async (_userId: string, _query: string, rules: any[]) => ({
      candidates: rules.map((rule) => ({ rule, score: 0.9 })),
      degraded: false,
    }));
    const selection = await selectApplicableRulePointersWithSemantic('u1', '完全无关的问法');
    expect(selection.semanticPointers).toHaveLength(0);
    expect(semantic.rank).toHaveBeenCalledWith('u1', expect.any(String), [], expect.anything(), expect.anything());
  });

  it('marks semantic degradation without failing the turn', async () => {
    semantic.rank.mockResolvedValue({ candidates: [], degraded: true });
    const selection = await selectApplicableRulePointersWithSemantic('u1', '完全无关的问法');
    expect(selection.complete).toBe(true);
    expect(selection.semanticPointers).toHaveLength(0);
    expect(selection.semanticDegraded).toBe(true);
  });
});