import { beforeEach, describe, expect, it, vi } from 'vitest';

const store = vi.hoisted(() => ({ doc: null as any, fail: false }));

vi.mock('../../../../src/main/logger', () => ({
  createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));

vi.mock('../../../../src/main/features/cognition/ontology/service', () => ({
  readOntologyDocument: () => {
    if (store.fail) throw new Error('store unavailable');
    return store.doc;
  },
}));

import {
  renderRulePointerLines,
  selectApplicableRulePointers,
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

const moduleRecord = (id = 'workload-metrics-module', overrides: Record<string, any> = {}) => ({
  ...base, id, kind: 'module', name: '工作量统计', description: '', scope: { kind: 'personal' }, ...overrides,
});

const ruleRecord = (id: string, overrides: Record<string, any> = {}) => ({
  ...base,
  id,
  kind: 'rule',
  moduleId: 'workload-metrics-module',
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

const WORKLOAD_TEXT = '做工作量统计时工时怎么算';
const WORKLOAD_RULE = {
  name: '工作量统计口径',
  applicableWhen: ['一切工作量与工时统计'],
};

beforeEach(() => {
  store.fail = false;
  store.doc = docOf(moduleRecord(), ruleRecord('workload-rule', WORKLOAD_RULE));
});

describe('selectApplicableRulePointers', () => {
  it('matches a rule by its recorded applicable conditions', () => {
    const selection = selectApplicableRulePointers('u1', WORKLOAD_TEXT);
    expect(selection.complete).toBe(true);
    expect(selection.pointers).toHaveLength(1);
    expect(selection.pointers[0]).toMatchObject({
      recordId: 'workload-rule',
      moduleId: 'workload-metrics-module',
      title: '工作量统计口径',
      match: 'condition',
    });
    expect(selection.pointers[0].score).toBeGreaterThan(0);
    expect(JSON.stringify(selection.pointers)).not.toContain('RULE_BODY_MARKER');
  });

  it('does not match an unrelated question', () => {
    expect(selectApplicableRulePointers('u1', '解释一下空指针异常').pointers).toHaveLength(0);
  });

  it('keeps the condition as the coverage denominator in longer questions', () => {
    const selection = selectApplicableRulePointers(
      'u1',
      '帮我看看做工作量统计时工时怎么算，另外下周的会议安排也确认一下',
    );
    expect(selection.pointers).toHaveLength(1);
  });

  it('lets forbidden conditions win over applicable conditions', () => {
    store.doc = docOf(moduleRecord(), ruleRecord('outline-rule', {
      ...WORKLOAD_RULE,
      applicableWhen: ['工作量统计'],
      forbiddenWhen: ['只要大纲'],
    }));
    expect(selectApplicableRulePointers('u1', '做工作量统计只要大纲').pointers).toHaveLength(0);
  });

  it('falls back to rule name and body when no conditions were recorded', () => {
    store.doc = docOf(moduleRecord(), ruleRecord('name-rule', { name: '工作量统计口径' }));
    const selection = selectApplicableRulePointers('u1', WORKLOAD_TEXT);
    expect(selection.pointers).toHaveLength(1);
    expect(selection.pointers[0].match).toBe('content');
  });

  it('matches a conditionless rule whose body carries the applicability wording', () => {
    store.doc = docOf(moduleRecord(), ruleRecord('body-rule', {
      name: '外部口径',
      requirement: '做工作量统计时，工时按「有效工作小时」计算。该规则适用于此后一切工作量与工时统计。',
    }));
    const selection = selectApplicableRulePointers('u1', WORKLOAD_TEXT);
    expect(selection.pointers).toHaveLength(1);
    expect(selection.pointers[0].match).toBe('content');
  });

  it('does not inject unconditioned rules whose name is unrelated', () => {
    store.doc = docOf(moduleRecord(), ruleRecord('weekly-rule', { name: '周报规则', requirement: '周报发给负责人' }));
    expect(selectApplicableRulePointers('u1', '随便聊聊').pointers).toHaveLength(0);
  });

  it('skips paused and archived rules', () => {
    store.doc = docOf(
      moduleRecord(),
      ruleRecord('paused-rule', { ...WORKLOAD_RULE, status: 'paused' }),
      ruleRecord('archived-rule', { ...WORKLOAD_RULE, status: 'archived' }),
    );
    expect(selectApplicableRulePointers('u1', WORKLOAD_TEXT).pointers).toHaveLength(0);
  });

  it('skips owner-only rules and owner-only modules', () => {
    store.doc = docOf(
      moduleRecord(),
      ruleRecord('private-rule', { ...WORKLOAD_RULE, access: 'owner_only' }),
    );
    expect(selectApplicableRulePointers('u1', WORKLOAD_TEXT).pointers).toHaveLength(0);

    store.doc = docOf(
      moduleRecord('private-module', { access: 'owner_only' }),
      ruleRecord('module-rule', { ...WORKLOAD_RULE, moduleId: 'private-module' }),
    );
    expect(selectApplicableRulePointers('u1', WORKLOAD_TEXT).pointers).toHaveLength(0);
  });

  it('respects project and workspace module visibility', () => {
    store.doc = docOf(
      moduleRecord('project-module', { scope: { kind: 'project', id: 'project-b' } }),
      ruleRecord('project-rule', { ...WORKLOAD_RULE, moduleId: 'project-module' }),
    );
    expect(selectApplicableRulePointers('u1', WORKLOAD_TEXT, { projectId: 'project-a' }).pointers).toHaveLength(0);
    expect(selectApplicableRulePointers('u1', WORKLOAD_TEXT, { projectId: 'project-b' }).pointers).toHaveLength(1);

    store.doc = docOf(
      moduleRecord('workspace-module', { scope: { kind: 'workspace', id: 'ws-2' } }),
      ruleRecord('workspace-rule', { ...WORKLOAD_RULE, moduleId: 'workspace-module' }),
    );
    expect(selectApplicableRulePointers('u1', WORKLOAD_TEXT, { workspaceId: 'ws-1' }).pointers).toHaveLength(0);
    expect(selectApplicableRulePointers('u1', WORKLOAD_TEXT, { workspaceId: 'ws-2' }).pointers).toHaveLength(1);
  });

  it('skips rules with typed task conditions instead of guessing applicability', () => {
    store.doc = docOf(moduleRecord(), ruleRecord('typed-rule', {
      ...WORKLOAD_RULE,
      condition: { kind: 'task', field: 'purpose', equals: 'weekly_report' },
    }));
    expect(selectApplicableRulePointers('u1', WORKLOAD_TEXT).pointers).toHaveLength(0);
  });

  it('caps pointers at three and keeps the rendered block bounded', () => {
    store.doc = docOf(
      moduleRecord(),
      ...Array.from({ length: 6 }, (_, index) => ruleRecord(`rule-${index}`, {
        ...WORKLOAD_RULE,
        name: `工作量统计口径第${index}版${'很长的标题'.repeat(10)}`,
      })),
    );
    const selection = selectApplicableRulePointers('u1', WORKLOAD_TEXT);
    expect(selection.pointers).toHaveLength(3);
    const block = renderRulePointerLines(selection);
    expect(block.length).toBeLessThanOrEqual(900);
    for (const line of block.split('\n')) expect(line.length).toBeLessThanOrEqual(180);
    expect(block).toContain('recordId:');
    expect(block).toContain('applies_when:');
    expect(block).not.toContain('RULE_BODY_MARKER');
  });

  it('annotates remaining active rules in the same module when capped at three', () => {
    store.doc = docOf(
      moduleRecord(),
      ...Array.from({ length: 5 }, (_, index) => ruleRecord(`rule-${index}`, {
        ...WORKLOAD_RULE,
        name: `工作量规则${index}`,
      })),
    );
    const selection = selectApplicableRulePointers('u1', WORKLOAD_TEXT);
    expect(selection.pointers).toHaveLength(3);
    expect(selection.pointers[0].moduleMoreCount).toBe(2);
    const block = renderRulePointerLines(selection);
    expect(block).toContain('+2 more in module');
    expect(block.match(/\+2 more in module/g)).toHaveLength(1);
    for (const line of block.split('\n')) expect(line.length).toBeLessThanOrEqual(180);
  });

  it('marks the selection truncated when the scan cap is reached', () => {
    store.doc = docOf(
      moduleRecord(),
      ...Array.from({ length: 501 }, (_, index) => ruleRecord(`rule-${index}`, WORKLOAD_RULE)),
    );
    const selection = selectApplicableRulePointers('u1', WORKLOAD_TEXT);
    expect(selection.scanned).toBe(500);
    expect(selection.truncated).toBe(true);
    expect(selection.complete).toBe(true);
  });

  it('returns no pointers for empty, greeting, or single-character text', () => {
    for (const text of ['', '你好', '工']) {
      const selection = selectApplicableRulePointers('u1', text);
      expect(selection.pointers).toHaveLength(0);
      expect(selection.complete).toBe(true);
    }
  });

  it('degrades without throwing when the ontology store is unreadable', () => {
    store.fail = true;
    const selection = selectApplicableRulePointers('u1', WORKLOAD_TEXT);
    expect(selection.pointers).toHaveLength(0);
    expect(selection.complete).toBe(false);
  });

  describe('long conditionless rules and file-path turn text (2026-11-27 repro)', () => {
    const REIMBURSEMENT_TURN = '这是 12 月的报销单，帮我汇总一下：\n/Users/yinzhenyu1/Desktop/工作量统计/场景_报销口径_2026-11-27/数据B/报销单_2026-12月.md';

    it('matches and prioritizes a >100-char conditionless rule over a shorter unrelated rule', () => {
      store.doc = docOf(
        moduleRecord('mod-reimbursement-collab', { name: '报销线协作说明' }),
        ruleRecord('r-reimbursement-gh-account-required', {
          moduleId: 'mod-reimbursement-collab',
          name: '报销线提交核对需本人提供账号名',
          requirement: '冯静雯、刘婷婷、刘海运、陈万康四人没有 GitHub 账号；核对报销线提交时需要四人各自提供账号名，在取得本人提供的账号名之前，不得以客户端仓库无提交记录判定其未工作。',
          strength: 'required',
          updatedAt: '2026-11-16T07:25:37.249Z',
        }),
        moduleRecord('mod-reimbursement-report-format', {
          name: '报销汇总输出规范',
          scopeNote: '适用于所有报销单汇总/报销金额统计的输出。',
        }),
        ruleRecord('r-reimbursement-report-format', {
          moduleId: 'mod-reimbursement-report-format',
          name: '报销汇总按四条固定排版输出',
          requirement: '做报销汇总时统一按以下四条输出：1）按人分开列，一人一组，不使用合并单元格；2）金额列右对齐并带千分位（如 ¥1,200）；3）无票据的项单独列在表格最下方，标注【无票据】，不计入合计；4）表格最后一行加“合计”，只统计有票据的金额。',
          strength: 'required',
          updatedAt: '2026-11-27T10:43:17.418Z',
        }),
      );

      const selection = selectApplicableRulePointers('u1', REIMBURSEMENT_TURN);
      expect(selection.pointers.length).toBeGreaterThanOrEqual(1);
      expect(selection.pointers[0].recordId).toBe('r-reimbursement-report-format');
      expect(selection.pointers[0].match).toBe('content');
      const gh = selection.pointers.find((pointer) => pointer.recordId === 'r-reimbursement-gh-account-required');
      if (gh) expect(selection.pointers[0].score).toBeGreaterThan(gh.score);
    });

    it('matches a >100-char conditionless rule via its headline even without module scopeNote', () => {
      store.doc = docOf(
        moduleRecord('mod-plain', { name: '个人规范' }),
        ruleRecord('r-long-format', {
          moduleId: 'mod-plain',
          name: '报销汇总按四条固定排版输出',
          requirement: '做报销汇总时统一按以下四条输出：1）按人分开列，一人一组，不使用合并单元格；2）金额列右对齐并带千分位（如 ¥1,200）；3）无票据的项单独列在表格最下方，标注【无票据】，不计入合计；4）表格最后一行加“合计”，只统计有票据的金额。',
          strength: 'required',
        }),
      );

      const selection = selectApplicableRulePointers('u1', REIMBURSEMENT_TURN);
      expect(selection.pointers).toHaveLength(1);
      expect(selection.pointers[0].recordId).toBe('r-long-format');
    });

    it('does not false-match rules from parent directory names in file paths', () => {
      store.doc = docOf(
        moduleRecord('workload-metrics-module', { name: '工作量统计' }),
        ruleRecord('workload-rule', {
          moduleId: 'workload-metrics-module',
          name: '工作量统计口径',
          applicableWhen: ['工作量统计'],
        }),
        ruleRecord('unrelated-long-rule', {
          moduleId: 'workload-metrics-module',
          name: '代码合并评审规范',
          requirement: '所有进入主干分支的代码变更都必须经过至少一名熟悉对应模块的工程师评审通过，且必须附带回归测试记录与变更影响面说明，不得直接跳过检查强行合入。',
        }),
      );

      const selection = selectApplicableRulePointers('u1', REIMBURSEMENT_TURN);
      expect(selection.pointers).toHaveLength(0);
    });

    it('preserves slash phrases and extracts filename stem for Windows and trailing-slash paths', () => {
      store.doc = docOf(
        moduleRecord('mod-reimb', { name: '报销规范' }),
        ruleRecord('r-reimb', {
          moduleId: 'mod-reimb',
          name: '报销单有票无票拆分规范',
          requirement: '按有票/无票分开列出报销单明细，合计只计有票据金额。',
        }),
      );

      expect(selectApplicableRulePointers(
        'u1',
        '请整理 C:\\Users\\alice\\Desktop\\工作量统计\\报销单_2026-12月.xlsx',
      ).pointers.map((pointer) => pointer.recordId)).toContain('r-reimb');
      expect(selectApplicableRulePointers(
        'u1',
        '按有票/无票整理一下 /Users/alice/Desktop/工作量统计/报销单目录/',
      ).pointers.map((pointer) => pointer.recordId)).toContain('r-reimb');
    });
  });
});

describe('renderRulePointerLines', () => {
  it('bounds custom budgets without truncating the first line below the cap', () => {
    store.doc = docOf(
      moduleRecord(),
      ...Array.from({ length: 6 }, (_, index) => ruleRecord(`rule-${index}`, WORKLOAD_RULE)),
    );
    const selection = selectApplicableRulePointers('u1', WORKLOAD_TEXT);
    const block = renderRulePointerLines(selection, { maxPointers: 5, maxChars: 120 });
    expect(block.split('\n').length).toBeGreaterThanOrEqual(1);
    expect(block.length).toBeLessThanOrEqual(120);
  });
});
